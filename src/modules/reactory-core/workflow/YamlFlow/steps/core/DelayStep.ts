/**
 * DelayStep - Adds delays between workflow steps
 * Useful for rate limiting, testing, or waiting for external systems
 *
 * How it waits:
 *
 *   - Up to the durable threshold (REACTORY_WORKFLOW_DELAY_DURABLE_THRESHOLD_MS,
 *     default one minute), with an in-process timer, as it always has. The engine
 *     wakes a sleeping run on its poll tick (every 10 seconds by default), so a
 *     durable sleep would turn a half-second pause into several seconds.
 *   - Above it, when the engine can suspend the run (`context.control.supportsSuspend`),
 *     with the engine's durable sleep: the step returns a sleep directive with the
 *     wake-up instant, the engine stores it on the execution pointer, and runs this
 *     step again when it is due, also after a restart. The second run finds its own
 *     marker in `context.control.persistenceData` and completes.
 *   - The standalone executor cannot suspend, so it always uses the timer.
 *
 * An in-process timer cannot wait longer than Node's limit (about 24.8 days; a
 * larger value fires at once), so a longer delay on that path fails the step.
 */

import { BaseYamlStep } from '../base/BaseYamlStep';
import { StepExecutionContext, StepExecutionResult, ValidationResult } from '../interfaces/IYamlStep';
import { ENV_RESTRICTED_MAX_DELAY_MS, restrictedMaxDelayMs } from '../../policy/RestrictedLimits';

/** The longest a Node timer can wait: 2^31 - 1 ms, about 24.8 days. */
export const MAX_IN_PROCESS_DELAY_MS = 2_147_483_647;

/** Delays up to this length use the in-process timer even when the engine could sleep durably. */
export const DEFAULT_DELAY_DURABLE_THRESHOLD_MS = 60_000;
export const ENV_DELAY_DURABLE_THRESHOLD_MS = 'REACTORY_WORKFLOW_DELAY_DURABLE_THRESHOLD_MS';

/** Key under which the step keeps its own state in the engine's persistence data. */
const RESUME_KEY = '__delay';

interface DelayResumeState {
  stepId: string;
  startedAt: number;
  wakeAt: number;
  duration: number;
}

/** Threshold from the environment; a missing, non-numeric or negative value means the default. Zero is allowed. */
export function delayDurableThresholdMs(): number {
  const raw = process.env[ENV_DELAY_DURABLE_THRESHOLD_MS];
  if (raw === undefined || String(raw).trim() === '') return DEFAULT_DELAY_DURABLE_THRESHOLD_MS;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : DEFAULT_DELAY_DURABLE_THRESHOLD_MS;
}

/**
 * Configuration interface for DelayStep
 */
export interface DelayStepConfig {
  /** Duration to delay in milliseconds */
  duration?: number;
  
  /** Duration in human-readable format (e.g., "5s", "1m", "2h") */
  durationText?: string;
  
  /** Whether step is enabled */
  enabled?: boolean;
  
  /** Optional message to log during delay */
  message?: string;
}

/**
 * Step for adding delays in workflow execution
 */
export class DelayStep extends BaseYamlStep {
  public readonly stepType = 'delay';
  
  /**
   * Execute the delay step
   * @param context - Execution context
   * @returns Promise resolving to execution result
   */
  protected async executeStep(context: StepExecutionContext): Promise<StepExecutionResult> {
    const config = this.config as DelayStepConfig;
    const message = config.message ? this.resolveTemplate(config.message, context) : null;
    const delayType = config.durationText ? 'text' : 'numeric';

    // The engine woke this step from a durable sleep it asked for earlier. The
    // limits were checked when the sleep began, so they are not checked again: an
    // operator lowering the maximum must not fail a delay that has already passed.
    const resumed = this.readResumeState(context);
    if (resumed) {
      const now = Date.now();
      if (now < resumed.wakeAt && context.control?.supportsSuspend === true) {
        return this.sleepUntil(resumed, message, delayType, context);
      }
      const actualDuration = now - resumed.startedAt;
      context.logger.debug(`Delay of ${resumed.duration}ms finished after ${actualDuration}ms (durable)`);
      return {
        success: true,
        outputs: {
          delayDuration: resumed.duration,
          actualDuration,
          message: message || undefined
        },
        metadata: {
          requestedDelay: resumed.duration,
          actualDelay: actualDuration,
          delayAccuracy: Math.abs(actualDuration - resumed.duration),
          delayType,
          durable: true
        }
      };
    }

    const duration = this.calculateDuration(config);
    if (!Number.isFinite(duration)) {
      return this.failure(context, `Delay duration ${String(duration)} is not a finite number of milliseconds`, { requestedDelay: duration });
    }

    // Over the cap the step fails rather than silently waiting less than asked.
    if (context.trustTier === 'restricted') {
      const maxDelay = restrictedMaxDelayMs();
      if (!(duration <= maxDelay)) {
        return this.failure(
          context,
          `Delay of ${duration}ms exceeds the ${maxDelay}ms maximum for restricted workflows ` +
            `(${ENV_RESTRICTED_MAX_DELAY_MS})`,
          { requestedDelay: duration, maxDelay },
        );
      }
    }
    
    if (message) {
      context.logger.info(`Delaying execution: ${message} (${duration}ms)`);
    } else {
      context.logger.debug(`Delaying execution for ${duration}ms`);
    }

    if (context.control?.supportsSuspend === true && duration > delayDurableThresholdMs()) {
      const startedAt = Date.now();
      return this.sleepUntil({ stepId: this.id, startedAt, wakeAt: startedAt + duration, duration }, message, delayType, context);
    }

    // A Node timer longer than its limit fires at once; refuse instead.
    if (duration > MAX_IN_PROCESS_DELAY_MS) {
      return this.failure(
        context,
        `Delay of ${duration}ms is longer than an in-process timer can wait (${MAX_IN_PROCESS_DELAY_MS}ms); ` +
          'it needs the durable workflow engine',
        { requestedDelay: duration, maxInProcessDelay: MAX_IN_PROCESS_DELAY_MS },
      );
    }
    
    const startTime = Date.now();
    
    // Execute the delay
    await this.delay(duration);
    
    const actualDuration = Date.now() - startTime;
    
    return {
      success: true,
      outputs: {
        delayDuration: duration,
        actualDuration,
        message: message || undefined
      },
      metadata: {
        requestedDelay: duration,
        actualDelay: actualDuration,
        delayAccuracy: Math.abs(actualDuration - duration),
        delayType
      }
    };
  }

  /** Ask the engine to suspend the run until `state.wakeAt` and run this step again. */
  private sleepUntil(
    state: DelayResumeState,
    message: string | null,
    delayType: string,
    context: StepExecutionContext,
  ): StepExecutionResult {
    const wakeAt = new Date(state.wakeAt).toISOString();
    context.logger.info(`Delay of ${state.duration}ms suspends the run until ${wakeAt}`);
    return {
      success: true,
      outputs: {
        delayDuration: state.duration,
        wakeAt,
        message: message || undefined
      },
      metadata: {
        requestedDelay: state.duration,
        delayType,
        durable: true
      },
      control: {
        sleep: { until: wakeAt },
        persist: { [RESUME_KEY]: { ...state } },
      },
    };
  }

  /** This step's own state from a durable sleep, when the engine is waking it from one. */
  private readResumeState(context: StepExecutionContext): DelayResumeState | null {
    const data = context.control?.persistenceData;
    const state = data && typeof data === 'object' ? (data as any)[RESUME_KEY] : undefined;
    if (!state || typeof state !== 'object') return null;
    if (state.stepId !== this.id) return null;
    const { startedAt, wakeAt, duration } = state;
    if (![startedAt, wakeAt, duration].every((v) => typeof v === 'number' && Number.isFinite(v))) return null;
    return { stepId: this.id, startedAt, wakeAt, duration };
  }

  private failure(context: StepExecutionContext, error: string, metadata: Record<string, any>): StepExecutionResult {
    context.logger.error(error);
    return { success: false, error, outputs: {}, metadata };
  }
  
  /**
   * Calculate duration from configuration
   * @param config - Step configuration
   * @returns Duration in milliseconds
   */
  private calculateDuration(config: DelayStepConfig): number {
    if (config.duration && typeof config.duration === 'number') {
      return config.duration;
    }
    
    if (config.durationText && typeof config.durationText === 'string') {
      return this.parseDurationText(config.durationText);
    }
    
    // Default to 1 second if no duration specified
    return 1000;
  }
  
  /**
   * Parse human-readable duration text
   * @param durationText - Duration text (e.g., "5s", "1m", "2h")
   * @returns Duration in milliseconds
   */
  private parseDurationText(durationText: string): number {
    const text = durationText.trim().toLowerCase();
    const match = text.match(/^(\d+(?:\.\d+)?)\s*([smhd]?)$/);
    
    if (!match) {
      throw new Error(`Invalid duration format: ${durationText}. Use format like "5s", "1m", "2h", or "3d"`);
    }
    
    const value = parseFloat(match[1]);
    const unit = match[2] || 's'; // Default to seconds
    
    switch (unit) {
      case 's': // seconds
        return value * 1000;
      case 'm': // minutes
        return value * 60 * 1000;
      case 'h': // hours
        return value * 60 * 60 * 1000;
      case 'd': // days
        return value * 24 * 60 * 60 * 1000;
      default:
        throw new Error(`Unsupported duration unit: ${unit}. Use s, m, h, or d`);
    }
  }
  
  /**
   * Execute the actual delay
   * @param duration - Duration in milliseconds
   * @returns Promise that resolves after the delay
   */
  private delay(duration: number): Promise<void> {
    return new Promise(resolve => {
      setTimeout(resolve, duration);
    });
  }
  
  /**
   * Validate the step configuration
   * @param config - Configuration to validate
   * @returns Validation result
   */
  public validateConfig(config: Record<string, any>): ValidationResult {
    const errors: string[] = [];
    const warnings: string[] = [];
    
    // Must have either duration or durationText
    if (!config.duration && !config.durationText) {
      errors.push('either duration (number) or durationText (string) is required');
    }
    
    // Validate duration if provided
    if (config.duration !== undefined) {
      if (typeof config.duration !== 'number' && typeof config.duration !== 'string') {
        errors.push('duration must be a number (milliseconds) or template string');
      } else if (typeof config.duration === 'number') {
        if (config.duration < 0) {
          errors.push('duration must be non-negative');
        } else if (config.duration > 24 * 60 * 60 * 1000) { // 24 hours
          warnings.push('duration is very long (>24 hours), this may cause workflow timeouts');
        }
      }
    }
    
    // Validate durationText if provided
    if (config.durationText !== undefined) {
      if (typeof config.durationText !== 'string') {
        errors.push('durationText must be a string');
      } else {
        try {
          const parsed = this.parseDurationText(config.durationText);
          if (parsed > 24 * 60 * 60 * 1000) { // 24 hours
            warnings.push('parsed duration is very long (>24 hours), this may cause workflow timeouts');
          }
        } catch (error) {
          errors.push(`invalid durationText format: ${error instanceof Error ? error.message : 'unknown error'}`);
        }
      }
    }
    
    // Warn if both are provided
    if (config.duration && config.durationText) {
      warnings.push('both duration and durationText provided, duration takes precedence');
    }
    
    return {
      valid: errors.length === 0,
      errors,
      warnings
    };
  }
}

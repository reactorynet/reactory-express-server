import { DataSource } from "typeorm";
import { registerTenantDataSource } from "@reactory/server-core/database/tenant/TenantRepository";
import { typeormPostgresOptions } from "@reactory/server-core/database/connectionOptions";
import { CORE_ENTITIES, CORE_MIGRATIONS } from "../migrations/typeorm/schema";
import { prepareSchemaOrExit, resolveSynchronize } from "@reactory/server-core/database/migrationGovernance";
import Audit from "./Audit";
import RateLimit from "./RateLimit";
import Application from "./Application";
import BusinessUnit from "./BusinessUnit";
import ClientComponent from "./ClientComponent";
import Comment from "./Comment";
import Content from "./Content";
import Cache from "./CoreCache";
import CoreCategory from "./CoreCategory";
import CoreFile from "./CoreFile";
import EmailQueue from "./EmailQueue";
import Menu from "./Menu";
import Notification from "./Notification";
import OperationalGroup from "./OperationalGroup";
import Organigram from "./Organigram";
import Organization from "./Organization";
import OrganizationInvitation from "./OrganizationInvitation";
import AgeDemographic from "./demographics/AgeDemographic";
import Demographic from "./demographics/Demographic";
import OrganizationDemographicSettings from "./demographics/OrganizationDemographicsSettings";
import DemographicDefinition from "./demographics/DemographicDefinition";
import DemographicValue from "./demographics/DemographicValue";
import OrganizationDemographicsPolicy from "./demographics/OrganizationDemographicsPolicy";
import PersonalDemographic from "./PersonalDemographic";
import Project from "./Project";
import ProjectBoard from "./ProjectBoard";
import { 
  ReactoryCalendar, 
  ReactoryCalendarEntry, 
  ReactoryCalendarParticipant, 
  ReactoryCalendarRecurrencePattern, 
  ReactoryCalendarWorkflowTrigger, 
  ReactoryCalendarServiceTrigger 
} from "./ReactoryCalendar";
import UserSession from "./UserSession";
import ReactoryArtifact from "./ReactoryArtifact";
import ReactoryClient from "./ReactoryClient";
import ReactoryFeatureFlag from "./ReactoryFeatureFlag";
import ReactoryModelMeta from "./ReactoryModelMeta";
import ReactoryFileImportPackage from "./ReactoryFileImportPackage";
import ReactoryFormSubmission from "./ReactoryFormSubmission";
import ReactorUserSecret from "./ReactorUserSecret";
import ReactoryResource from "./ReactoryResource";
import ReactorySupportTicket from "./ReactorySupportTicket";
import ReactoryTranslation from "./ReactoryTranslation";
import Region from "./Region";
import StatisticPackage, { StatisticModel as Statistic } from "./Statistic";
import Task from "./Task";
import Team from "./Team";
import Template from "./Template";
import Theme from "./Theme";
import User from "./User";
import UserDemographic from "./UserDemographics";
import UserSecret from "./UserSecret";
import WorkflowDefinition from "./WorkflowDefinition";
import WorkflowSchedule from "./WorkflowSchedule";
import Reactory from "@reactorynet/reactory-core";
import logger from "@reactory/server-core/logging";
import { encoder, strongRandom } from "@reactory/server-core/utils";
import Hash from "@reactory/server-core/utils/hash";


// Host, credentials and TLS come from src/database/connectionOptions.ts (WP-B4):
// REACTORY_POSTGRES_* first, then the POSTGRES_* names the env files ship with.
export const PostgresDataSource = new DataSource({
  type: "postgres",
  ...typeormPostgresOptions(),
  // Schema changes go through migrations outside development; see
  // src/database/migrationGovernance.ts. REACTORY_POSTGRES_SYNCHRONIZE overrides.
  synchronize: false,
  entities: CORE_ENTITIES,
  ...CORE_MIGRATIONS,
});

// Lets getTenantRepository(context, Entity) find this DataSource (WP-B2).
registerTenantDataSource(PostgresDataSource);

/**
 * The generic form submission pipeline filters inside the `form_data` JSONB
 * document (see SubmissionFilter.ts). TypeORM cannot express a GIN index
 * through its decorators, so it is created alongside the schema sync. Without
 * it every containment / key lookup degrades to a sequential scan once a
 * popular form accumulates submissions.
 */
export const createFormSubmissionIndexes = async (
  context?: Reactory.Server.IReactoryContext,
): Promise<void> => {
  try {
    await PostgresDataSource.query(
      'CREATE INDEX IF NOT EXISTS idx_reactory_form_submission_data ' +
      'ON reactory_form_submission USING GIN (form_data jsonb_path_ops)',
    );
  } catch (indexErr) {
    // A missing GIN index slows the explorer down, it does not break it, so a
    // failure here must not take the whole startup with it.
    const message = `Could not create the form submission JSONB index: ${indexErr.message}`;
    if (context) context.log(message, { indexErr }, 'warn', 'ReactoryCoreModels');
    else logger.warn(message);
  }
};

export type CoreModelTypes =
  | typeof PostgresDataSource
  | typeof Audit
  | typeof Application
  | typeof BusinessUnit
  | typeof AgeDemographic
  | typeof Demographic
  | typeof OrganizationDemographicSettings
  | typeof DemographicDefinition
  | typeof DemographicValue
  | typeof OrganizationDemographicsPolicy
  | typeof ClientComponent
  | typeof Comment
  | typeof Content
  | typeof Cache
  | typeof CoreCategory
  | typeof ReactoryFileImportPackage
  | typeof ReactoryFormSubmission
  | typeof ReactoryModelMeta
  | typeof CoreFile
  | typeof ReactorySupportTicket
  | typeof ReactoryTranslation
  | typeof EmailQueue
  | typeof Menu
  | typeof Notification
  | typeof OperationalGroup
  | typeof Organigram
  | typeof Organization
  | typeof OrganizationInvitation
  | typeof PersonalDemographic
  | typeof Project
  | typeof ProjectBoard
  | typeof ReactoryArtifact
  | typeof ReactorUserSecret
  | typeof ReactoryClient
  | typeof ReactoryFeatureFlag
  | typeof ReactoryResource
  | typeof ReactoryTranslation
  | typeof ReactoryCalendar
  | typeof ReactoryCalendarEntry
  | typeof ReactoryCalendarParticipant
  | typeof ReactoryCalendarRecurrencePattern
  | typeof ReactoryCalendarWorkflowTrigger
  | typeof ReactoryCalendarServiceTrigger
  | typeof Region
  | typeof Statistic
  | typeof StatisticPackage
  | typeof Task
  | typeof Team
  | typeof Template
  | typeof Theme
  | typeof User
  | typeof UserDemographic
  | typeof UserSession
  | typeof UserSecret
  | typeof WorkflowDefinition
  | typeof WorkflowSchedule;


export { default as User } from './User';
export { default as Audit } from './Audit';
export { default as Application } from './Application';
export { default as BusinessUnit } from './BusinessUnit';
export { default as AgeDemographic } from './demographics/AgeDemographic';
export { default as Demographic } from './demographics/Demographic';
export { default as OrganizationDemographicSettings } from './demographics/OrganizationDemographicsSettings';
export { default as DemographicDefinition } from './demographics/DemographicDefinition';
export { default as DemographicValue } from './demographics/DemographicValue';
export { default as OrganizationDemographicsPolicy } from './demographics/OrganizationDemographicsPolicy';
export { default as ClientComponent } from './ClientComponent';
export { default as Comment } from './Comment';
export { default as Content } from './Content';
export { default as Cache } from './CoreCache';
export { default as CoreCategory } from './CoreCategory';
export { default as CoreFile } from './CoreFile';
export { default as EmailQueue } from './EmailQueue';
export { default as Menu } from './Menu';
export { default as Notification } from './Notification';
export { default as OperationalGroup } from './OperationalGroup';
export { default as Organigram } from './Organigram';
export { default as Organization } from './Organization';
export { default as OrganizationInvitation } from './OrganizationInvitation';
export { ORGANIZATION_INVITATION_STATUSES } from './OrganizationInvitation';
export type {
  OrganizationInvitationStatus,
  IOrganizationInvitation,
  IOrganizationInvitationDocument,
} from './OrganizationInvitation';
export { default as PersonalDemographic } from './PersonalDemographic';
export { default as Project } from './Project';
export { default as ProjectBoard } from './ProjectBoard';
export { default as ReactoryArtifact } from './ReactoryArtifact';
export { default as ReactorUserSecret } from './ReactorUserSecret';
export { default as ReactoryClient } from './ReactoryClient';
export { default as ReactoryFeatureFlag } from './ReactoryFeatureFlag';
export { ReactoryFeatureFlagValueSchema } from './ReactoryFeatureFlag';
export { default as ReactoryResource } from './ReactoryResource';
export { default as ReactorySupportTicket } from './ReactorySupportTicket';
export { default as ReactoryTranslation } from './ReactoryTranslation';
export { default as Region } from './Region';
export { default as Statistic } from './Statistic';
export { default as StatisticPackage } from './Statistic';
export { default as Task } from './Task';
export { default as Team } from './Team';
export { default as Template } from './Template';
export { default as Theme } from './Theme';
export { default as UserDemographic } from './UserDemographics';
export { 
  ReactoryCalendar, 
  ReactoryCalendarEntry, 
  ReactoryCalendarParticipant, 
  ReactoryCalendarRecurrencePattern, 
  ReactoryCalendarWorkflowTrigger, 
  ReactoryCalendarServiceTrigger 
} from './ReactoryCalendar';
export { default as UserSession } from './UserSession';
export { default as UserSecret } from './UserSecret';
export type { IUserSecret, IUserSecretDocument } from './UserSecret';
export { default as ReactoryFormSubmission } from './ReactoryFormSubmission';
export { default as WorkflowDefinition } from './WorkflowDefinition';
export type {
  IWorkflowDefinition,
  IWorkflowDefinitionAccess,
  IWorkflowDefinitionDocument,
  IWorkflowSecretRequirement,
  WorkflowDefinitionStatus,
  WorkflowDefinitionTrustTier,
  WorkflowDefinitionVisibility,
} from './WorkflowDefinition';
export { default as WorkflowSchedule } from './WorkflowSchedule';
export type {
  IWorkflowSchedule,
  IWorkflowScheduleDocument,
  IWorkflowScheduleError,
  IWorkflowScheduleWorkflowRef,
} from './WorkflowSchedule';

export const ModelDefinitions: Reactory.IReactoryComponentDefinition<CoreModelTypes>[] =
  [
    {
      nameSpace: "core",
      name: "Audit",
      version: "1.0.0",
      description: "Provides an audit model for the server",
      stem: "audit",
      tags: ["audit", "core", "system"],
      component: Audit,
      domain: Reactory.ComponentDomain.model,
      overwrite: false,
      roles: [],
      features: [
        {
          feature: "audit",
          action: ["create", "read"],
          description:
            "Audit feature allows for creating and reading of audit records",
          stem: "audit",
          featureType: Reactory.FeatureType.object,
        },
      ],
    },
    {
      nameSpace: "core",
      name: "ReactoryPostgresDataSource",
      version: "1.0.0",
      description:
        "Provides a postgres data source for the reactory core server functionality",
      stem: "postgres",
      tags: ["postgres", "core", "system"],
      component: PostgresDataSource,
      domain: Reactory.ComponentDomain.model,
      overwrite: false,
      onStartup: async (context: Reactory.Server.IReactoryContext) => {
        await PostgresDataSource.initialize();
        await prepareSchemaOrExit(PostgresDataSource, {
          label: "reactory-core Postgres",
          synchronize: resolveSynchronize(process.env.REACTORY_POSTGRES_SYNCHRONIZE),
          log: (message) => context.info(message),
        });
        const repo = PostgresDataSource.getRepository(Audit);
        const audit = new Audit();
        audit.user = "system";
        audit.action = "db-sync";
        audit.source = process.env.SERVER_ID || "reactory-server-local";
        audit.createdAt = new Date();
        audit.signature = Hash(encoder.encodeState(audit)).toString();
        repo.save(audit);
        await createFormSubmissionIndexes(context);
        context.debug("Postgres Data Source ready");        
      },
    },
    {
      nameSpace: "core",
      name: "Application",
      version: "1.0.0",
      description: "Provides an application model for the server",
      stem: "application",
      tags: ["application", "core", "system"],
      component: Application,
      domain: Reactory.ComponentDomain.model,
      onStartup: async (context: Reactory.Server.IReactoryContext) => {
        let reactoryApp = await Application.findOne({ title: "Reactory" });

        if (!reactoryApp) {
          logger.info("Adding Reactory Core Definition");
          reactoryApp = new Application({
            title: "Reactory",
            description: "Core Reactory Application",
            version: process.env.VERSION || "1.0.0",
            createdAt: new Date(),
            updatedAt: new Date(),
          });
          await reactoryApp.save();
          context.state.application = reactoryApp;
        }
      },
      overwrite: true,
      roles: [],
      features: [],
    },
    {
      nameSpace: "core",
      name: "BusinessUnit",
      version: "1.0.0",
      description: "Provides a business unit model for the server",
      stem: "business-unit",
      tags: ["business-unit", "core", "system"],
      component: BusinessUnit,
      domain: "model",
      overwrite: true,
      roles: [],
      features: [],
    },
    {
      nameSpace: "core",
      name: "OrganizationInvitation",
      version: "1.0.0",
      description:
        "Provides a pending organization membership invitation model for the server",
      stem: "organization-invitation",
      tags: ["organization", "invitation", "membership", "core", "system"],
      component: OrganizationInvitation,
      domain: "model",
      overwrite: true,
      roles: [],
      features: [],
    },
    {
      nameSpace: "core",
      name: "Demographic",
      version: "1.0.0",
      description: "Provides a demographic definition model for an organization",
      stem: "demographic",
      tags: ["demographic", "demographics", "organization", "core", "system"],
      component: Demographic,
      domain: "model",
      overwrite: true,
      roles: [],
      features: [],
    },
    {
      nameSpace: "core",
      name: "AgeDemographic",
      version: "1.0.0",
      description: "Provides an age band demographic model for an organization",
      stem: "age-demographic",
      tags: ["age-demographic", "demographic", "demographics", "organization", "core", "system"],
      component: AgeDemographic,
      domain: "model",
      overwrite: true,
      roles: [],
      features: [],
    },
    {
      nameSpace: "core",
      name: "OrganizationDemographicSettings",
      version: "1.0.0",
      description: "Provides the demographic settings policy model for an organization",
      stem: "organization-demographic-settings",
      tags: ["organization-demographic-settings", "demographic", "demographics", "organization", "core", "system"],
      component: OrganizationDemographicSettings,
      domain: "model",
      overwrite: true,
      roles: [],
      features: [],
    },
    {
      nameSpace: "core",
      name: "DemographicDefinition",
      version: "1.0.0",
      description:
        "Provides an organization-scoped demographic definition model for the server",
      stem: "demographic-definition",
      tags: ["demographic-definition", "demographic", "demographics", "organization", "core", "system"],
      component: DemographicDefinition,
      domain: "model",
      overwrite: true,
      roles: [],
      features: [],
    },
    {
      nameSpace: "core",
      name: "DemographicValue",
      version: "1.0.0",
      description:
        "Provides an organization-scoped demographic value model for the server",
      stem: "demographic-value",
      tags: ["demographic-value", "demographic", "demographics", "organization", "core", "system"],
      component: DemographicValue,
      domain: "model",
      overwrite: true,
      roles: [],
      features: [],
    },
    {
      nameSpace: "core",
      name: "OrganizationDemographicsPolicy",
      version: "1.0.0",
      description:
        "Provides the demographics policy model for an organization",
      stem: "organization-demographics-policy",
      tags: ["organization-demographics-policy", "demographic", "demographics", "organization", "core", "system"],
      component: OrganizationDemographicsPolicy,
      domain: "model",
      overwrite: true,
      roles: [],
      features: [],
    },
    {
      nameSpace: "core",
      name: "ClientComponent",
      version: "1.0.0",
      description: "Provides a client component model for the server",

      stem: "client-component",
      tags: ["client-component", "core", "system"],
      component: ClientComponent,
      domain: "model",
      overwrite: true,
      roles: [],
      features: [],
    },
    {
      nameSpace: "core",
      name: "Comment",
      version: "1.0.0",
      description: "Provides a comment model for the server",

      stem: "comment",
      tags: ["comment", "core", "system"],
      component: Comment,
      domain: "model",
      overwrite: true,
      roles: [],
      features: [],
    },
    {
      nameSpace: "core",
      name: "Content",
      version: "1.0.0",
      description: "Provides a content model for the server",

      stem: "content",
      tags: ["content", "core", "system"],
      component: Content,
      domain: "model",
      overwrite: true,
      roles: [],
      features: [],
    },
    {
      nameSpace: "core",
      name: "CoreCache",
      version: "1.0.0",
      description: "Provides a cache model for the server",

      stem: "core-cache",
      tags: ["core-cache", "core", "system"],
      component: Cache,
      domain: "model",
      overwrite: true,
      roles: [],
      features: [],
    },
    {
      nameSpace: "core",
      name: "CoreCategory",
      version: "1.0.0",
      description: "Provides a category model for the server",

      stem: "core-category",
      tags: ["core-category", "core", "system"],
      component: CoreCategory,
      domain: "model",
      overwrite: true,
      roles: [],
      features: [],
    },
    {
      nameSpace: "core",
      name: "CoreFile",
      version: "1.0.0",
      description: "Provides a file model for the server",

      stem: "core-file",
      tags: ["core-file", "core", "system"],
      component: CoreFile,
      domain: "model",
      overwrite: true,
      roles: [],
      features: [],
    },
    {
      nameSpace: "core",
      name: "ReactorySupportTicket",
      version: "1.0.0",
      description: "Provides a support ticket model for the server",

      stem: "reactory-support-ticket",
      tags: ["reactory-support-ticket", "reactory", "system"],
      component: ReactorySupportTicket,
      domain: "model",
      overwrite: true,
      roles: [],
      features: [],
    },
    {
      nameSpace: "core",
      name: "ReactoryTranslation",
      version: "1.0.0",
      description: "Provides a translation model for the server",
      stem: "reactory-translation",
      tags: ["reactory-translation", "reactory", "system"],
      component: ReactoryTranslation,
      domain: "model",
      overwrite: true,
      roles: [],
      features: [],
    },
    {
      nameSpace: "core",
      name: "EmailQueue",
      version: "1.0.0",
      description: "Provides an email queue model for the server",
      stem: "email-queue",
      tags: ["email-queue", "core", "system"],
      component: EmailQueue,
      domain: "model",
      overwrite: true,
      roles: [],
      features: [],
    },
    {
      nameSpace: "core",
      name: "Menu",
      version: "1.0.0",
      description: "Provides a menu model for the server",
      stem: "menu",
      tags: ["menu", "core", "system"],
      component: Menu,
      domain: "model",
      overwrite: true,
      roles: [],
      features: [],
    },
    {
      nameSpace: "core",
      name: "Notification",
      version: "1.0.0",
      description: "Provides a notification model for the server",

      stem: "notification",
      tags: ["notification", "core", "system"],
      component: Notification,
      domain: "model",
      overwrite: true,
      roles: [],
      features: [],
    },
    {
      nameSpace: "core",
      name: "OperationalGroup",
      version: "1.0.0",
      description: "Provides an operational group model for the server",

      stem: "operational-group",
      tags: ["operational-group", "core", "system"],
      component: OperationalGroup,
      domain: "model",
      overwrite: true,
      roles: [],
      features: [],
    },
    {
      nameSpace: "core",
      name: "Organigram",
      version: "1.0.0",
      description: "Provides an organigram model for the server",

      stem: "organigram",
      tags: ["organigram", "core", "system"],
      component: Organigram,
      domain: "model",
      overwrite: true,
      roles: [],
      features: [],
    },
    {
      nameSpace: "core",
      version: "1.0.0",
      name: "Organization",
      description: "Provides an organization model for the server",

      stem: "organization",
      tags: ["organization", "core", "system"],
      component: Organization,
      domain: "model",
      overwrite: true,
      roles: [],
      features: [],
    },
    {
      nameSpace: "core",
      version: "1.0.0",
      name: "PersonalDemographic",
      description: "Provides a personal demographic model for the server",

      stem: "personal-demographic",
      tags: ["personal-demographic", "core", "system"],
      component: PersonalDemographic,
      domain: "model",
      overwrite: true,
      roles: [],
      features: [],
    },
    {
      nameSpace: "core",
      version: "1.0.0",
      name: "Project",
      description: "Provides a project model for the server",
      stem: "project",
      tags: ["project", "core", "system"],
      component: Project,
      domain: "model",
      overwrite: true,
      roles: [],
      features: [],
    },
    {
      nameSpace: "core",
      version: "1.0.0",
      name: "ProjectBoard",
      description: "Provides a project board model for the server",

      stem: "project-board",
      tags: ["project-board", "core", "system"],
      component: ProjectBoard,
      domain: "model",
      overwrite: true,
      roles: [],
      features: [],
    },
    {
      nameSpace: "core",
      version: "1.0.0",
      name: "ReactoryFeatureFlag",
      description: "Provides a feature flag model for registering and querying available feature flags",
      stem: "reactory-feature-flag",
      tags: ["feature-flag", "reactory", "system"],
      component: ReactoryFeatureFlag,
      domain: "model",
      overwrite: true,
      roles: [],
      features: [],
    },
    {
      nameSpace: "core",
      version: "1.0.0",
      name: "ReactoryClient",
      description: "Provides a reactory client model for the server",
      stem: "reactory-client",
      tags: ["reactory-client", "reactory", "system"],
      component: ReactoryClient,
      domain: "model",
      onStartup: ReactoryClient.onStartup,
      overwrite: true,
      roles: [],
      features: [],
    },
    {
      nameSpace: "core",
      version: "1.0.0",
      name: "ReactoryArtifact",
      description: "Pages assembled from content, forms and client components",
      stem: "reactory-artifact",
      tags: ["reactory-artifact", "artifact", "page"],
      component: ReactoryArtifact,
      domain: "model",
      overwrite: true,
      roles: [],
      features: [],
    },
    {
      nameSpace: "core",
      version: "1.0.0",
      name: "ReactoryResource",
      description: "Provides a reactory resource model for the server",

      stem: "reactory-resource",
      tags: ["reactory-resource", "reactory", "system"],
      component: ReactoryResource,
      domain: "model",
      overwrite: true,
      roles: [],
      features: [],
    },
    {
      nameSpace: "core",
      version: "1.0.0",
      name: "Region",
      description: "Provides a region model for the server",
      stem: "region",
      tags: ["region", "core", "system"],
      component: Region,
      domain: "model",
      overwrite: true,
      roles: [],
      features: [],
    },
    {
      nameSpace: "core",
      version: "1.0.0",
      name: "Statistic",
      description: "Provides a statistic model for the server",
      stem: "statistic",
      tags: ["statistic", "core", "system"],
      component: Statistic,
      domain: "model",
      overwrite: true,
      roles: [],
      features: [],
    },
    {
      nameSpace: "statistic",
      version: "1.0.0",
      name: "StatisticPackage",
      description: "Provides a statistic package model for the server",

      stem: "statistic-package",
      tags: ["statistic-package", "statistic", "system"],
      component: StatisticPackage,
      domain: "model",
      overwrite: true,
      roles: [],
      features: [],
    },
    {
      nameSpace: "core",
      version: "1.0.0",
      name: "Task",
      description: "Provides a task model for the server",

      stem: "task",
      tags: ["task", "core", "system"],
      component: Task,
      domain: "model",
      overwrite: true,
      roles: [],
      features: [],
    },
    {
      nameSpace: "core",
      version: "1.0.0",
      name: "Team",
      description: "Provides a team model for the server",

      stem: "team",
      tags: ["team", "core", "system"],
      component: Team,
      domain: "model",
      overwrite: true,
      roles: [],
      features: [],
    },
    {
      nameSpace: "core",
      name: "Template",
      version: "1.0.0",
      description: "Provides a template model for the server",

      stem: "template",
      tags: ["template", "core", "system"],
      component: Template,
      domain: "model",
      overwrite: true,
      roles: [],
      features: [],
    },
    {
      nameSpace: "core",
      name: "Theme",
      version: "1.0.0",
      description: "Provides a theme model for the server",

      stem: "theme",
      tags: ["theme", "core", "system"],
      component: Theme,
      domain: "model",
      overwrite: true,
      roles: [],
      features: [],
    },
    {
      nameSpace: "core",
      name: "User",
      version: "1.0.0",
      description: "Provides a user model for the server",
      stem: "user",
      tags: ["user", "core", "system"],
      component: User,
      domain: "model",
      overwrite: true,
      onStartup: async (context: Reactory.Server.IReactoryContext) => {
        logger.debug(`Checking for system admin user`);
        let email = process.env.SYSADMIN_EMAIL || 'system@local.host';
        let sysAdminUser = await User.findOne({
          email,
        });

        if (sysAdminUser === null) {
          logger.debug(`System admin user not found, creating default user`);
          sysAdminUser = new User({
            username: "sysadmin",
            firstName: "System",
            lastName: "User",
            email,
            authProvider: "LOCAL",
            providerId: "reactory-system",
            lastLogin: new Date(),
            roles: ["SYSADMIN"],
            legacyId: -1,
            createdAt: new Date(),
            updatedAt: new Date(),
          });
          await sysAdminUser.setPassword(strongRandom(16));
          await sysAdminUser.save().then();
        }
        context.state.sysAdmin = sysAdminUser;
      },
      roles: [],
      features: [],
    },
    {
      nameSpace: "core",
      name: "UserDemographics",
      version: "1.0.0",
      description: "Provides a user demographics model for the server",
      stem: "user-demographics",
      tags: ["user-demographics", "core", "system"],
      component: UserDemographic,
      domain: "model",
      overwrite: true,
      roles: [],
      features: [],
    },
    {
      nameSpace: "core",
      name: "ReactoryCalendar",
      version: "1.0.0",
      component: ReactoryCalendar,
      domain: "model",
      overwrite: true,
      roles: [],
      features: [],
      description: "Provides a calendar model for the server",
      stem: "reactory-calendar",
      tags: ["reactory-calendar", "reactory", "system"],
    },
    {
      nameSpace: "core",
      name: "ReactoryCalendarEntry",
      version: "1.0.0",
      component: ReactoryCalendarEntry,
      domain: "model",
      overwrite: true,
      roles: [],
      features: [],
      description: "Provides a calendar entry model for the server",
      stem: "reactory-calendar-entry",
      tags: ["reactory-calendar-entry", "reactory", "system"],
    },
    {
      nameSpace: "core",
      name: "ReactoryCalendarParticipant",
      version: "1.0.0",
      component: ReactoryCalendarParticipant,
      domain: "model",
      overwrite: true,
      roles: [],
      features: [],
      description: "Provides a calendar participant model for the server",
      stem: "reactory-calendar-participant",
      tags: ["reactory-calendar-participant", "reactory", "system"],
    },
    {
      nameSpace: "core",
      name: "ReactoryCalendarRecurrencePattern",
      version: "1.0.0",
      component: ReactoryCalendarRecurrencePattern,
      domain: "model",
      overwrite: true,
      roles: [],
      features: [],
      description: "Provides a calendar recurrence pattern model for the server",
      stem: "reactory-calendar-recurrence-pattern",
      tags: ["reactory-calendar-recurrence-pattern", "reactory", "system"],
    },
    {
      nameSpace: "core",
      name: "ReactoryCalendarWorkflowTrigger",
      version: "1.0.0",
      component: ReactoryCalendarWorkflowTrigger,
      domain: "model",
      overwrite: true,
      roles: [],
      features: [],
      description: "Provides a calendar workflow trigger model for the server",
      stem: "reactory-calendar-workflow-trigger",
      tags: ["reactory-calendar-workflow-trigger", "reactory", "system"],
    },
    {
      nameSpace: "core",
      name: "ReactoryFormSubmission",
      version: "1.0.0",
      component: ReactoryFormSubmission,
      domain: "model",
      overwrite: true,
      roles: [],
      features: [],
      description:
        "Stores submissions captured through the generic form submission pipeline",
      stem: "reactory-form-submission",
      tags: ["reactory-form-submission", "forms", "system"],
    },
    {
      nameSpace: "core",
      name: "ReactoryCalendarServiceTrigger",
      version: "1.0.0",
      component: ReactoryCalendarServiceTrigger,
      domain: "model",
      overwrite: true,
      roles: [],
      features: [],
      description: "Provides a calendar service trigger model for the server",
      stem: "reactory-calendar-service-trigger",
      tags: ["reactory-calendar-service-trigger", "reactory", "system"],
    },
    {
      nameSpace: "core",
      name: "WorkflowDefinition",
      version: "1.0.0",
      component: WorkflowDefinition,
      domain: "model",
      overwrite: true,
      roles: [],
      features: [],
      description:
        "Stores user-owned workflow definitions: one draft and the published versions of each workflow",
      stem: "workflow-definition",
      tags: ["workflow-definition", "workflow", "system"],
    },
    {
      nameSpace: "core",
      name: "WorkflowSchedule",
      version: "1.0.0",
      component: WorkflowSchedule,
      domain: "model",
      overwrite: true,
      roles: [],
      features: [],
      description:
        "Stores workflow schedules kept in the database, such as user-owned schedules, with their run counters",
      stem: "workflow-schedule",
      tags: ["workflow-schedule", "workflow", "system"],
    },
    {
      nameSpace: "core",
      name: "UserSecret",
      version: "1.0.0",
      component: UserSecret,
      domain: "model",
      overwrite: true,
      roles: [],
      features: [],
      description:
        "Stores encrypted secrets in each user's keychain, per client. Values are only readable through core.UserKeychainService",
      stem: "user-secret",
      tags: ["user-secret", "keychain", "security", "system"],
    },
    {
      nameSpace: "core",
      name: "ReactorUserSecret",
      version: "1.0.0",
      component: ReactorUserSecret,
      domain: "model",
      overwrite: true,
      roles: [],
      features: [],
      description:
        "Stores a user's named credentials encrypted; a read path returns metadata only",
      stem: "reactor-user-secret",
      tags: ["secret", "credential", "wallet", "system"],
    },
  ];

export default ModelDefinitions;

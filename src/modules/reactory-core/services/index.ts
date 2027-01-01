import moment from "moment";
import EmailService from './EmailService'
import { TemplateService } from './TemplateService'
import FileService from './ReactoryFileService';
import FileSSETransportManagerDefinition from './FileSSETransportManager';
import { ReactoryExcelWriterServiceDefinition } from '@reactory/server-core/excel/ExcelWriter';
import OrganizationServiceDefinition from '@reactory/server-modules/reactory-core/services/OrganizationService';
import DemographicsServiceDefinition from '@reactory/server-modules/reactory-core/services/DemographicsService';
import GoogleMapsService from "./location/GoogleMapsService";
import Processors from './ETL/Processors';
import ReactoryPackageManager from './ETL/ReactoryPackageManager';
import UserService from './UserService';
import WorkflowService from './Workflow/ReactoryWorkflowService';
import WorkflowArchiveService from './Workflow/WorkflowArchiveService';
import WorkflowAccessService from '@reactory/server-modules/reactory-core/workflow/access/WorkflowAccessService';
import UserKeychainService from './Keychain/UserKeychainService';
import FetchService from './FetchService';
import PdfService from './PdfService';
import ReactorySupportService from "./ReactorySupportService";
import ReactorySupportWorkflowService from "./ReactorySupportWorkflowService";
import SystemService from './SystemService';
import ReactoryFormService from './FormService';
import ReactoryModuleCompilerService from './ReactoryModuleCompilerService';
import ReactoryTranslationService from "./TranslationService";
import ReactoryContentService from './ReactoryContentService';
import { ReactoryArtifactServiceDefinition } from './ReactoryArtifactService';
import ReactoryNLPService from './ReactoryNLPService';
import ReactoryModelRegistry from "./ReactoryModelRegistryService";
import ReactorySearchService from "./ReactorySearchService";
import { RedisService } from "./RedisService";
import RateLimiterService from './RateLimiterService';
import { ReactoryAuditServiceDefinition } from './ReactoryAuditService';
import { ReactoryEnvironmentServiceDefinition } from './ReactoryEnvironmentService';
import ReactoryStatisticsService from './Statistics/StatisticsService';
import { ReactoryCalendarService } from './ReactoryCalendarService';
import { ReactoryCalendarEntryService } from './ReactoryCalendarEntryService';
import { ReactoryCalendarIntegrationService } from './ReactoryCalendarIntegrationService';
//custom services to be expressed here
import GeneratorServices from './generators';
import SecurityService from './SecurityService';
import ReactorySQLService from './ReactorySQLService';
import ReactoryFormSubmissionService from './FormSubmission';
import { ReactoryUserSecretServiceDefinition } from './ReactoryUserSecretService';
import ReactoryWorkspaceService from './ReactoryWorkspaceService';


const services = [
  GoogleMapsService,
  ...Processors,
  EmailService,
  TemplateService,
  FileService,
  FileSSETransportManagerDefinition,
  ReactoryExcelWriterServiceDefinition,
  OrganizationServiceDefinition,
  DemographicsServiceDefinition,
  ReactoryPackageManager.reactory,
  UserService,
  WorkflowService,
  WorkflowArchiveService,
  WorkflowAccessService,
  UserKeychainService,
  FetchService.reactory,
  PdfService.reactory,
  ReactorySupportService,
  ReactorySupportWorkflowService,
  SystemService.reactory,
  ReactoryFormService.reactory,
  ReactoryFormSubmissionService,
  ReactoryWorkspaceService,
  ReactoryModuleCompilerService.reactory,
  ReactoryTranslationService.reactory,
  ReactoryContentService.reactory,
  ReactoryArtifactServiceDefinition,
  ReactoryNLPService,
  ReactoryModelRegistry,
  ReactorySearchService,
  ReactorySQLService.reactory,
  RedisService,
  RateLimiterService,
  ReactoryAuditServiceDefinition,
  ReactoryEnvironmentServiceDefinition,
  ReactoryUserSecretServiceDefinition,
  ReactoryStatisticsService,
  ReactoryCalendarService,
  ReactoryCalendarEntryService,
  ReactoryCalendarIntegrationService,
  ...GeneratorServices,
  SecurityService,
]

export default services;
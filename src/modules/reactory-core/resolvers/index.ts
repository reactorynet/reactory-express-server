import ApiStatus from './ApiStatus';
import Organization from './Organization/Organization';
import OrganizationThemeResolver from './Organization/OrganizationThemeResolver';
import DemographicResolver from './Demographics/DemographicResolver';
import BusinessUnitResolver from './Organization/BusinessUnitResolver';
import TeamResolver from './Organization/TeamResolver';
import ReactoryContent from './ReactoryContent';
import ReactoryArtifactResolver from './ReactoryArtifact';
import ReactoryUserSecretResolver from './ReactoryUserSecret';
import UserEmail from './Emails/UserEmails';
import TemplateResolver from './Template/TemplateResolver';
import { 
  ProfileResolver, 
  UserResolver, 
  UserImportResolver,
  UserMembershipResolver,
  UserKeychainResolver,
 } from './User';
import ReactorySQLResolver from './SQL/ReactorySQLResolver';
import ReactoryGraphQLResolver from './GraphQL/ReactoryGraphQLResolver';
import ReactoryCacheResolver from './Cache/CacheResolver';
import ReactoryFileResolver from './ReactoryFile/ReactoryFile';
import ReactoryWorkspaceResolver from './ReactoryWorkspace';
import SupportResolver from './Support/SupportResolver';
import CommentResolver from './Comment/Comment';
import Resources from './System/Resources';
import Statistics from './System/Statistics';
import { ReactoryClientResolver, ClientComponentResolver, ClientRouteResolver } from './System/ReactoryClientResolver';
import ReactoryTranslationResolver from './System/ReactoryTranslation';
import ReactoryForm, { ReactoryFormSubmissionResolver } from './ReactoryForm';
import ReactoryMenuResolver from './Menu/MenuResolver';
import NaturalResolver from './System/NaturalResolver';
import WorkflowResolver from './Workflow/WorkflowResolver';
import TaskResolver from './Task/TaskResolver';
import AuditResolver from './System/AuditResolver';
import FeatureFlagResolver from './System/FeatureFlagResolver';
import ReactoryRoleResolver from './System/ReactoryRoleResolver';
import ReactoryModuleResolver from './System/ReactoryModuleResolver';
import EnvironmentResolver from './System/EnvironmentResolver';
import SubresourceIntegrityResolver from './System/SubresourceIntegrityResolver';

import { mergeGraphResolver } from '@reactory/server-core/utils';

export default mergeGraphResolver([
  ApiStatus,
  ReactoryClientResolver,
  SubresourceIntegrityResolver,
  ClientComponentResolver,
  ClientRouteResolver,
  BusinessUnitResolver,
  Resources,
  Statistics,
  TeamResolver,
  UserResolver,
  UserEmail,
  UserImportResolver,
  UserMembershipResolver,
  UserKeychainResolver,
  ReactoryContent,
  ReactoryArtifactResolver,
  ReactoryUserSecretResolver,
  ProfileResolver,
  ReactorySQLResolver,
  ReactoryGraphQLResolver,
  ReactoryCacheResolver,
  ReactoryFileResolver,
  ReactoryWorkspaceResolver,
  TemplateResolver,
  SupportResolver,
  CommentResolver,
  ReactoryForm,
  ReactoryFormSubmissionResolver,
  Organization,
  OrganizationThemeResolver,
  DemographicResolver,
  ReactoryTranslationResolver,
  ReactoryMenuResolver,
  NaturalResolver,
  WorkflowResolver,
  TaskResolver,
  AuditResolver,
  FeatureFlagResolver,
  ReactoryRoleResolver,
  ReactoryModuleResolver,
  EnvironmentResolver,
]);

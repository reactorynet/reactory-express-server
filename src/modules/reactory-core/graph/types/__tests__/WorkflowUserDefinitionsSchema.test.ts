/**
 * WP-32: the definition part of the workflow GraphQL contract.
 *
 * Builds the schema from every core SDL file, the way the server assembles
 * it, so a type the new fields name (User, Organization, Team, ...) that does
 * not exist fails here, and checks the agreed shape of what client packages
 * build on.
 */
jest.mock('../../../../../logging', () => ({ debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

import {
  GraphQLEnumType,
  GraphQLInputObjectType,
  GraphQLObjectType,
  GraphQLSchema,
} from 'graphql';
import { makeExecutableSchema } from '@graphql-tools/schema';
import CoreTypeDefinitions from '../index';

const buildCoreSchema = (): GraphQLSchema => {
  // Merged the way the server builds its schema (makeExecutableSchema).
  return makeExecutableSchema({
    typeDefs: [
      'type Query { _: Boolean } type Mutation { _: Boolean } type Subscription { _: Boolean }',
      ...(CoreTypeDefinitions as unknown[]).map((sdl) => String(sdl)),
    ],
  });
};

describe('the workflow definition contract', () => {
  const schema = buildCoreSchema();
  const object = (name: string) => schema.getType(name) as GraphQLObjectType;
  const fieldTypes = (name: string) => Object.fromEntries(
    Object.values(object(name).getFields()).map((field) => [field.name, String(field.type)]),
  );
  const args = (root: 'Query' | 'Mutation', field: string) => Object.fromEntries(
    (root === 'Query' ? schema.getQueryType() : schema.getMutationType())!.getFields()[field].args
      .map((argument) => [argument.name, String(argument.type)]),
  );
  const enumValues = (name: string) => (schema.getType(name) as GraphQLEnumType).getValues().map((value) => value.name);

  it('adds ownership and sharing to a registered workflow', () => {
    expect(fieldTypes('RegisteredWorkflow')).toMatchObject({
      origin: 'WorkflowOrigin',
      owner: 'User',
      trustTier: 'WorkflowTrustTier',
      myPermissions: '[WorkflowPermission!]!',
      requiredSecrets: '[WorkflowSecretRequirement!]',
      access: 'WorkflowAccess',
    });
    expect(enumValues('WorkflowOrigin')).toEqual(['MODULE', 'CATALOG', 'USER']);
    expect(enumValues('WorkflowTrustTier')).toEqual(['TRUSTED', 'RESTRICTED']);
    expect(enumValues('WorkflowPermission')).toEqual(['VIEW', 'EXECUTE', 'SCHEDULE', 'EDIT', 'MANAGE']);
  });

  it('filters the workflow list by scope and owner', () => {
    const filter = (schema.getType('WorkflowFilterInput') as GraphQLInputObjectType).getFields();
    expect(String(filter.scope.type)).toBe('WorkflowScope');
    expect(String(filter.ownerId.type)).toBe('String');
    expect(enumValues('WorkflowScope')).toEqual(['ALL', 'MINE', 'SHARED_WITH_ME', 'PLATFORM']);
  });

  it('exposes a step\'s trust level in the step catalog', () => {
    expect(fieldTypes('WorkflowStepCatalogEntry')).toMatchObject({ trust: 'WorkflowStepTrust!', acceptsSecrets: 'Boolean!' });
    expect(enumValues('WorkflowStepTrust')).toEqual(['SAFE', 'PRIVILEGED']);
  });

  it('describes a user workflow in every state', () => {
    expect(fieldTypes('UserWorkflow')).toMatchObject({
      id: 'String!',
      nameSpace: 'String!',
      name: 'String!',
      owner: 'User',
      trustTier: 'WorkflowTrustTier!',
      status: 'UserWorkflowStatus!',
      yaml: 'String!',
      designer: 'String',
      versions: '[UserWorkflowVersion!]!',
      problems: '[WorkflowDefinitionProblem!]!',
      access: 'WorkflowAccess!',
      myPermissions: '[WorkflowPermission!]!',
    });
    expect(fieldTypes('UserWorkflowVersion')).toMatchObject({
      registration: 'UserWorkflowRegistration!', problems: '[WorkflowDefinitionProblem!]!',
    });
    expect(fieldTypes('WorkflowAccess')).toMatchObject({
      visibility: 'WorkflowVisibility!', organizations: '[Organization!]', businessUnits: '[BusinessUnit!]', teams: '[Team!]', users: '[User!]',
    });
  });

  it('offers no way to set the namespace, client, owner or trust tier', () => {
    for (const input of ['CreateUserWorkflowInput', 'SaveUserWorkflowDraftInput', 'WorkflowAccessInput']) {
      const fields = Object.keys((schema.getType(input) as GraphQLInputObjectType).getFields());
      expect(fields).not.toEqual(expect.arrayContaining(['nameSpace']));
      for (const forbidden of ['nameSpace', 'clientId', 'clientKey', 'ownerId', 'owner', 'trustTier']) {
        expect(fields).not.toContain(forbidden);
      }
    }
  });

  it('has the queries and mutations, with their arguments', () => {
    expect(args('Query', 'userWorkflows')).toEqual({ filter: 'UserWorkflowFilterInput', pagination: 'PaginationInput' });
    expect(args('Query', 'userWorkflow')).toEqual({ nameSpace: 'String!', name: 'String!' });
    expect(args('Mutation', 'createUserWorkflow')).toEqual({ input: 'CreateUserWorkflowInput!' });
    expect(args('Mutation', 'saveUserWorkflowDraft')).toEqual({ nameSpace: 'String!', name: 'String!', input: 'SaveUserWorkflowDraftInput!' });
    expect(args('Mutation', 'publishUserWorkflow')).toEqual({ nameSpace: 'String!', name: 'String!', version: 'String' });
    expect(args('Mutation', 'disableUserWorkflow')).toEqual({ nameSpace: 'String!', name: 'String!', version: 'String' });
    expect(args('Mutation', 'enableUserWorkflow')).toEqual({ nameSpace: 'String!', name: 'String!', version: 'String' });
    expect(args('Mutation', 'deleteUserWorkflow')).toEqual({ nameSpace: 'String!', name: 'String!' });
    expect(args('Mutation', 'setUserWorkflowAccess')).toEqual({ nameSpace: 'String!', name: 'String!', access: 'WorkflowAccessInput!' });
    expect(String(schema.getMutationType()!.getFields().publishUserWorkflow.type)).toBe('UserWorkflowPublishResult');
  });

  it('adds promotion to the trusted tier (WP-34) without changing what exists', () => {
    expect(args('Mutation', 'promoteUserWorkflow')).toEqual({ nameSpace: 'String!', name: 'String!', contentHash: 'String!', note: 'String' });
    expect(args('Mutation', 'withdrawUserWorkflowPromotion')).toEqual({ nameSpace: 'String!', name: 'String!', version: 'String!', reason: 'String!' });
    expect(String(schema.getMutationType()!.getFields().promoteUserWorkflow.type)).toBe('UserWorkflowPromotionResult');
    expect(String(schema.getMutationType()!.getFields().withdrawUserWorkflowPromotion.type)).toBe('UserWorkflow');
    expect(fieldTypes('UserWorkflowVersion')).toMatchObject({
      trustTier: 'WorkflowTrustTier!', contentHash: 'String', promotion: 'UserWorkflowPromotion',
    });
    expect(fieldTypes('UserWorkflow')).toMatchObject({ trustTier: 'WorkflowTrustTier!', contentHash: 'String' });
    expect(fieldTypes('UserWorkflowPromotion')).toEqual({
      version: 'String!', contentHash: 'String!', promotedBy: 'User', promotedById: 'String!', promotedAt: 'DateTime',
      sourceVersion: 'String', note: 'String', selfPromotion: 'Boolean!', withdrawnAt: 'DateTime', withdrawnBy: 'User',
      withdrawnById: 'String', withdrawalReason: 'String', holds: 'Boolean!',
    });
    expect(fieldTypes('UserWorkflowPromotionResult')).toMatchObject({
      promoted: 'Boolean!', version: 'String', workflowId: 'String', sourceVersion: 'String', registered: 'Boolean!',
      trustTier: 'WorkflowTrustTier', problems: '[WorkflowDefinitionProblem!]!', warnings: '[WorkflowDefinitionProblem!]!',
      removedVersions: '[String!]!', definition: 'UserWorkflow!',
    });
    for (const input of ['CreateUserWorkflowInput', 'SaveUserWorkflowDraftInput']) {
      const fields = Object.keys((schema.getType(input) as GraphQLInputObjectType).getFields());
      for (const forbidden of ['promotion', 'promotedBy', 'promotedAt', 'tier']) expect(fields).not.toContain(forbidden);
    }
  });

  it('adds step approval (WP-37): two queries and one mutation, and nothing of the run but what the approver is shown', () => {
    expect(String(schema.getQueryType()!.getFields().workflowStepApprovals.type)).toBe('[WorkflowStepApproval!]!');
    expect(args('Query', 'workflowStepApproval')).toEqual({ id: 'String!' });
    expect(String(schema.getQueryType()!.getFields().workflowStepApproval.type)).toBe('WorkflowStepApproval');
    expect(args('Mutation', 'answerWorkflowStepApproval')).toEqual({ id: 'String!', decision: 'WorkflowStepApprovalDecision!', reason: 'String' });
    expect(String(schema.getMutationType()!.getFields().answerWorkflowStepApproval.type)).toBe('WorkflowStepApprovalAnswer!');
    expect(enumValues('WorkflowStepApprovalDecision')).toEqual(['APPROVE_ONCE', 'APPROVE_FOR_RUN', 'REJECT']);
    expect(enumValues('WorkflowStepApprovalStatus')).toEqual(['PENDING', 'APPROVED', 'REJECTED', 'EXPIRED', 'SUPERSEDED', 'CLOSED']);
    expect(fieldTypes('WorkflowStepApproval')).toEqual({
      id: 'String!', status: 'WorkflowStepApprovalStatus!', nameSpace: 'String!', name: 'String!', version: 'String!',
      contentHash: 'String!', startedBy: 'WorkflowStepApprovalPerson!', step: 'WorkflowStepApprovalStep!',
      configuration: 'JSON', configurationTruncated: 'Boolean!', fingerprint: 'String!',
      privilegedSteps: '[WorkflowStepApprovalStep!]!', requestedAt: 'DateTime!', expiresAt: 'DateTime!',
      callerStartedRun: 'Boolean!', answeredAt: 'DateTime', answeredById: 'String',
      decision: 'WorkflowStepApprovalDecision', scope: 'WorkflowStepApprovalScope', reason: 'String',
    });
    expect(enumValues('AuditResource')).toContain('APPROVAL');
  });
});

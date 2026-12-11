# Workflow Routes API

This document describes the REST API endpoints for the Reactory Workflow Engine.

## Base URL

All workflow endpoints are prefixed with `/workflow`.

## Authentication

Every endpoint requires a signed-in user. Send the user's JWT as a bearer
token (`Authorization: Bearer <token>`), together with the client headers the
server expects on every request (`x-client-key`, `x-client-pwd`). The token
the client holds before sign-in (the anonymous token) is refused. A request
without a valid user token is answered with `401 Unauthorized`.

## Authorization

Each endpoint needs at least one of the roles listed for it, held in the
current client. These are the roles the equivalent GraphQL operation needs
(`resolvers/Workflow/WorkflowResolver.ts`). A caller without them gets
`403 Forbidden`.

Every handler then goes through `core.ReactoryWorkflowService@1.0.0` with the
caller's own context, so the same per-workflow and per-run checks apply as
for GraphQL:

- Workflows are listed, read and started only when the caller may see and
  start them. A workflow the caller may not see is answered for exactly like
  an unknown one (`404`).
- A run is visible to the user who started it, and to workflow administrators
  and operators of the client it belongs to. Anyone else gets `404`, as for
  an unknown run.

## Endpoints Overview

| Endpoint | Roles (any of) | GraphQL equivalent |
| --- | --- | --- |
| `GET /workflow/status` | ADMIN, WORKFLOW_ADMIN, WORKFLOW_OPERATOR | `workflowSystemStatus` |
| `GET /workflow/workflows` | USER | `workflows` |
| `GET /workflow/workflows/{nameSpace}/{name}` | USER | `workflow` |
| `POST /workflow/start/{workflowId}` | USER | `startWorkflow` |
| `GET /workflow/instance/{instanceId}` | USER | `workflowInstance` |
| `POST /workflow/instance/{instanceId}/pause` | WORKFLOW_ADMIN, WORKFLOW_OPERATOR | `pauseWorkflowInstance` |
| `POST /workflow/instance/{instanceId}/resume` | WORKFLOW_ADMIN, WORKFLOW_OPERATOR | `resumeWorkflowInstance` |
| `DELETE /workflow/instance/{instanceId}` | WORKFLOW_ADMIN, WORKFLOW_OPERATOR | `cancelWorkflowInstance` |
| `GET /workflow/schedules` | ADMIN, WORKFLOW_ADMIN, WORKFLOW_OPERATOR | `workflowSchedules` |
| `POST /workflow/schedules` | ADMIN, WORKFLOW_ADMIN | `createWorkflowSchedule` (answers `501`) |
| `GET /workflow/schedules/{scheduleId}` | ADMIN, WORKFLOW_ADMIN, WORKFLOW_OPERATOR | `workflowSchedules` |
| `PUT /workflow/schedules/{scheduleId}` | ADMIN, WORKFLOW_ADMIN | `updateWorkflowSchedule` (answers `501`) |
| `DELETE /workflow/schedules/{scheduleId}` | ADMIN, WORKFLOW_ADMIN | `stopSchedule` (stops it; the file stays) |
| `POST /workflow/schedules/{scheduleId}/start` | ADMIN, WORKFLOW_ADMIN | `startSchedule` |
| `POST /workflow/schedules/{scheduleId}/stop` | ADMIN, WORKFLOW_ADMIN | `stopSchedule` |
| `POST /workflow/schedules/reload` | ADMIN, WORKFLOW_ADMIN | `reloadSchedules` |
| `GET /workflow/audit` | ADMIN, WORKFLOW_ADMIN | `workflowAuditLog` |
| `GET /workflow/metrics` | ADMIN, WORKFLOW_ADMIN, WORKFLOW_OPERATOR | `workflowMetrics` |
| `GET /workflow/configs` | ADMIN, WORKFLOW_ADMIN | `workflowConfigurations` |

Notes:

- `GET /workflow/workflows` lists only the workflows the caller may see. The
  `search` filter matches the name, namespace, description, version, tags and
  author. `stats.total` is the number of workflows returned.
- `GET /workflow/audit` answers from the workflow service's audit log, which
  is the same source as the `workflowAuditLog` query.

## Usage Examples

### Starting a Workflow

The run belongs to the caller: it is recorded with the caller's identity and
client, and with the origin `api`. The request body is the workflow's start
data; it cannot change the run's identity or origin. Give the version as part
of the id (`nameSpace.name@version`), or as the `version` query parameter when
the id has none.

```bash
curl -X POST http://localhost:4000/workflow/start/my-workflow \
  -H "Authorization: Bearer YOUR_TOKEN" \
  -H "x-client-key: YOUR_CLIENT_KEY" \
  -H "x-client-pwd: YOUR_CLIENT_PASSWORD" \
  -H "Content-Type: application/json" \
  -d '{
    "inputData": "test",
    "priority": "normal"
  }'
```

Response:
```json
{
  "instanceId": "abc123",
  "workflowId": "my-workflow",
  "version": "1.0.0",
  "status": "started",
  "timestamp": "2025-08-30T10:00:00.000Z"
}
```

### Getting System Status

```bash
curl -X GET http://localhost:4000/workflow/status \
  -H "Authorization: Bearer YOUR_TOKEN"
```

Response:
```json
{
  "system": {
    "initialized": true,
    "status": "healthy",
    "timestamp": "2025-08-30T10:00:00.000Z"
  },
  "lifecycle": {
    "totalInstances": 150,
    "runningInstances": 5,
    "completedInstances": 140,
    "failedInstances": 5,
    "averageExecutionTime": 2500
  },
  "errors": [],
  "configuration": {
    "totalConfigurations": 10,
    "lastModified": "2025-08-30T09:00:00.000Z"
  },
  "security": {
    "totalAuditEntries": 1000,
    "securityEvents": 0,
    "lastAuditEntry": "2025-08-30T09:55:00.000Z"
  }
}
```

### Pausing a Workflow Instance

```bash
curl -X POST http://localhost:4000/workflow/instance/abc123/pause \
  -H "Authorization: Bearer YOUR_TOKEN"
```

Response:
```json
{
  "instanceId": "abc123",
  "status": "paused",
  "timestamp": "2025-08-30T10:01:00.000Z"
}
```

### Getting Workflow Schedules

```bash
curl -X GET http://localhost:4000/workflow/schedules \
  -H "Authorization: Bearer YOUR_TOKEN"
```

Response:
```json
{
  "schedules": [
    {
      "id": "daily-report",
      "config": {
        "id": "daily-report",
        "name": "Daily Report Generation",
        "workflow": {
          "id": "generate-reports",
          "version": "1.0"
        },
        "schedule": {
          "cron": "0 6 * * *",
          "timezone": "UTC",
          "enabled": true
        }
      },
      "lastRun": "2025-08-30T06:00:00.000Z",
      "nextRun": "2025-08-31T06:00:00.000Z",
      "runCount": 30,
      "errorCount": 0,
      "isRunning": false
    }
  ],
  "stats": {
    "totalSchedules": 1,
    "activeSchedules": 1,
    "totalRuns": 30,
    "totalErrors": 0,
    "lastRun": "2025-08-30T06:00:00.000Z"
  },
  "timestamp": "2025-08-30T10:00:00.000Z"
}
```

### Getting Audit Logs

```bash
curl -X GET "http://localhost:4000/workflow/audit?page=1&limit=10&action=start" \
  -H "Authorization: Bearer YOUR_TOKEN"
```

Response:
```json
{
  "logs": [
    {
      "id": "audit-1",
      "userId": "user123",
      "action": "start",
      "resource": "workflow",
      "resourceId": "my-workflow",
      "details": {
        "version": "1",
        "inputData": "test"
      },
      "timestamp": "2025-08-30T10:00:00.000Z",
      "ipAddress": "192.168.1.100",
      "userAgent": "curl/7.68.0"
    }
  ],
  "pagination": {
    "page": 1,
    "limit": 10,
    "total": 1,
    "pages": 1
  },
  "timestamp": "2025-08-30T10:00:00.000Z"
}
```

## Error Handling

All endpoints return consistent error responses:

```json
{
  "error": "Error type",
  "message": "Detailed error message",
  "timestamp": "2025-08-30T10:00:00.000Z"
}
```

Common HTTP status codes:
- `200` - Success
- `201` - Created
- `400` - Bad Request (validation failed, or the operation could not be carried out)
- `401` - Unauthorized (no signed-in user)
- `403` - Forbidden (the caller lacks the endpoint's roles)
- `404` - Not Found (unknown, or not visible to the caller)
- `500` - Internal Server Error
- `501` - Not Implemented (creating and updating schedules)

## Schedule Management Notes

Schedule creation, updates, and permanent deletion require file system access and are currently not supported via API. These operations return `501 Not Implemented` status with instructions on how to perform them:

1. **Creating Schedules**: Create YAML configuration files in the schedules directory
2. **Updating Schedules**: Modify the YAML configuration files
3. **Deleting Schedules**: Remove the YAML configuration files
4. **Applying Changes**: Use the `/workflow/schedules/reload` endpoint

### Schedule Configuration File Format

Create files with naming pattern `{schedule-id}-schedule.yaml` in the schedules directory:

```yaml
id: "daily-report"
name: "Daily Report Generation"
description: "Generate daily reports for all clients"

workflow:
  id: "generate-reports"
  version: "1.0"
  nameSpace: "reporting"

schedule:
  cron: "0 6 * * *"  # Daily at 6 AM
  timezone: "UTC"
  enabled: true

properties:
  reportTypes:
    - "sales"
    - "analytics"
  outputPath: "/reports/daily"

retry:
  attempts: 3
  delay: 300  # 5 minutes

timeout: 1800  # 30 minutes
maxConcurrent: 1
```

## Workflow Instance States

Workflow instances can be in the following states:
- `PENDING` - Waiting to start
- `RUNNING` - Currently executing
- `PAUSED` - Temporarily stopped
- `COMPLETED` - Finished successfully
- `FAILED` - Finished with error
- `CANCELLED` - Cancelled by user
- `CLEANING_UP` - Performing cleanup operations

## Workflow Priorities

Workflows can have the following priorities:
- `LOW` - Low priority execution
- `NORMAL` - Normal priority (default)
- `HIGH` - High priority execution
- `CRITICAL` - Critical priority execution

## Security Features

- Every endpoint requires a signed-in user and the roles listed above.
- Access to workflows and runs is decided by `core.WorkflowAccessService`
  through the workflow service, the same decision GraphQL uses.
- Starts through this API are recorded with the caller's identity and the
  origin `api`.

## Development and Testing

To test the workflow routes locally:

1. Start the Reactory server:
   ```bash
   cd /path/to/reactory-express-server
   bin/start.sh
   ```

2. Sign in to get a user token, then use curl, Postman, or similar tools to
   test the endpoints (`test-routes.sh` reads the token from `WORKFLOW_TOKEN`)
3. Check the swagger documentation at the API explorer

For development, refer to the workflow engine documentation in the `src/workflow/README.md` file for detailed architecture information.

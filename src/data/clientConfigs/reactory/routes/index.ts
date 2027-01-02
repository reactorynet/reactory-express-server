import Reactory from '@reactorynet/reactory-core';
import {  
  loginroute,
  logoutroute,
  resetpasswordroute,
  forgotpasswordroute,
  registerRoute,  
  communicatortemplatesroute,
  artifactroutes,
} from '@reactory/server-core/data/clientConfigs/helpers/defaultRoutes';
import { ENVIRONMENT } from '@reactory/server-core/types/constants';
import safeUrl from '@reactory/server-core/utils/url/safeUrl';
import {
  SUPPORT_TICKET_DETAILS_ROUTE_KEY,
  SUPPORT_TICKET_DETAILS_ROUTE_PATH,
  SUPPORT_TICKET_DETAILS_FORM_ID,
  SUPPORT_TICKET_REFERENCE_PROP,
  SUPPORT_TICKET_REFERENCE_PARAM,
} from '@reactory/server-core/modules/reactory-core/forms/Support/shared/ticketReference';
import { codeCosmosLocation, codeCosmosRoute } from '@reactory/server-core/data/clientConfigs/helpers/codeCosmos';



const routes: Reactory.Routing.IReactoryRoute[] = [
  {
    ...loginroute,
    args: [
      {
        key: "forgotEnabled",
        value: {
          type: "bool",
          forgotEnabled: true,
        },
      },
      {
        key: "magicLink",
        value: {
          type: "bool",
          magicLink: false,
        },
      },
      {
        key: "authlist",
        value: {
          type: "array",
          authlist: [
            "local",
            {
              provider: "google",
              component: "core.GoogleLoginButton@1.0.0",
              props: {
                url: safeUrl([
                  process?.env?.API_URI_ROOT ?? "http://localhost:4000",
                  "auth/google/start?x-client-key=\${reactory.CLIENT_KEY}",
                ]),
              },
            },
            {
              provider: "microsoft",
              component: "core.MicrosoftLoginButton@1.0.0",
              props: {
                url: safeUrl([
                  process?.env?.API_URI_ROOT ?? "http://localhost:4000",
                  "auth/microsoft/start?x-client-key=\${reactory.CLIENT_KEY}",
                ]),
              },
            },
            {
              provider: "github",
              component: "core.GitHubLoginButton@1.0.0",
              props: {
                url: safeUrl([
                  process?.env?.API_URI_ROOT ?? "http://localhost:4000",
                  "auth/github/start?x-client-key=\${reactory.CLIENT_KEY}",
                ]),
              },
            },
            {
              provider: "okta",
              component: "core.OktaLoginButton@1.0.0",
              props: {
                url: safeUrl([
                  process?.env?.API_URI_ROOT ?? "http://localhost:4000",
                  "auth/okta/start?x-client-key=\${reactory.CLIENT_KEY}",
                ]),
              },
            },
          ],
        },
      },
    ],
  },
  registerRoute,
  {
    key: "about",
    title: "About Reactory",
    path: "/about/*",
    public: true,
    exact: true,
    roles: ["USER", "ANON"],
    componentFqn: "core.StaticContent@1.0.0",
    args: [
      {
        key: "slug",
        value: {
          type: "string",
          slug: "about-reactory",
        },
      },
    ],
  },
  {
    key: "whats-new",
    title: "What's new",
    path: "/whats-new/*",
    public: true,
    exact: true,
    componentFqn: "core.StaticContent@1.0.0",
    roles: ["USER"],
    args: [
      {
        key: "slug",
        value: {
          type: "string",
          slug: "whats-new-reactory-platform",
        },
      },
    ],
  },
  {
    key: "blog",
    title: "Blog Path",
    public: true,
    exact: false,
    componentFqn: "core.StaticContent@1.0.0",
    path: "/blog/:blog_slug",
    roles: ["ANON", "USER"],
    componentProps: {
      slugSource: "route",
      slugSourceProps: {
        paramId: "blog_slug",
      },
    },
  },
  {
    // P0-09 (LMS Readiness, decision A5): the Knowledge Base library route lived
    // only in the booktutor client config, so a signed-in user of this client
    // had no way to reach the library. Mirrored verbatim from
    // clientConfigs/booktutor/routes/index.ts — same key, path convention and
    // component FQN (`kb.LibraryHome@1.0.0`, provided by reactory-kb) so the
    // same /library URL resolves the same screen in both clients.
    key: "library-category-home",
    title: "Library Home",
    path: "/library/:category?/:subcategory?/\?search=:searchTerm?",
    public: false,
    exact: false,
    roles: ["USER"],
    componentFqn: "kb.LibraryHome@1.0.0",
    componentProps: {
      mode: "view",
      formData: {
        category: "${route.category}",
        subcategory: "${route.subcategory || ''}",
        quickSearch: "${query.search || ''}",
      },
    },
  },
  {
    key: "support-home",
    title: "Support Home",
    path: "/support/",
    public: true,
    exact: true,
    roles: ["USER"],
    componentFqn: "core.StaticContent@1.0.0",
    componentProps: {
      slug: "support-home",
    },
  },

  {
    key: "reactory-docs-root",
    title: "Docs List",
    path: "/docs/",
    public: false,
    exact: true,
    roles: ["USER"],
    componentFqn: "core.StaticContent@1.0.0",
    componentProps: {
      slug: "reactory-docs-root",
    },
  },

  {
    key: "reactory-docs-slug",
    title: "Docs List",
    path: "/docs/:slug",
    public: false,
    exact: false,
    roles: ["USER"],
    componentFqn: "core.StaticContent@1.0.0",
    componentProps: {
      slugSource: "route",
      slugSourceProps: {
        paramId: "slug",
        slugPrefix: "reactory-docs-",
      },
    },
  },
  logoutroute,
  forgotpasswordroute,
  resetpasswordroute,
  {
    key: "home_authenticated",
    title: "Home (Authenticated)",
    path: "/",
    public: false,
    exact: true,
    roles: ["USER"],
    componentFqn: "reactory.MyApplications@1.0.0",
  },
  {
    key: "home_guest",
    title: "Home (Guest)",
    path: "/",
    public: true,
    exact: true,
    roles: ["ANON"],
    componentFqn: "core.StaticContent@1.0.0",
    componentProps: {
      slug: "reactory-home-guest",
    },
  },
  {
    key: "modules",
    title: "Server Modules",
    path: "/reactory-server/*",
    public: false,
    exact: true,
    roles: ["SYS-ADMIN", "ADMIN"],
    componentFqn: "reactory.ServerModules@1.0.0",
  },
  {
    key: "environment",
    title: "Environment",
    path: "/environment",
    public: false,
    exact: true,
    roles: ["ADMIN"],
    // Registered by the reactory-core client plugin.
    componentFqn: "core.EnvironmentVariables@1.0.0",
  },
  {
    key: "application_detail",
    title: "Application",
    path: "/applications/:applicationId",
    public: false,
    exact: false,
    roles: ["USER"],
    componentFqn: "reactory.Application@1.0.0",
    componentProps: {
      applicationId: "${route.applicationId}",
    },
    args: [
      {
        key: "mode",
        value: {
          type: "string",
          mode: "view",
        },
      },
    ],
  },
  {
    key: "profile",
    title: "Profile",
    path: "/profile",
    public: false,
    roles: ["USER"],
    componentFqn: "core.UserProfile@1.0.1",
    componentProps: {
      withPeers: true,
      withMemberships: true,
      withOrganigram: true,
      components: [],
    },
  },
  // "My Comments" lookup surface — lists every comment the signed-in user has
  // authored, with a back-link to the originating content, chat session or
  // support ticket. Back-links are derived from the comment's context +
  // contextId (see core.MyComments / commentResourceLinks).
  {
    key: "my-comments",
    title: "My Comments",
    path: "/my/comments",
    public: false,
    exact: true,
    roles: ["USER"],
    componentFqn: "core.MyComments@1.0.0",
  },
  {
    key: "forms_with_mode_and_id",
    title: "Form with mode and id",
    path: "/forms/:formId/:mode/:id/*",
    public: false,
    roles: ["USER"],
    componentFqn: "core.ReactoryRouter@1.0.0",
    args: [
      {
        key: "routePrefix",
        value: {
          routePrefix: "forms",
        },
      },
    ],
    exact: false,
  },
  {
    key: "forms_with_mode",
    title: "Form with mode",
    path: "/forms/:formId/:mode",
    public: false,
    roles: ["USER"],
    componentFqn: "core.ReactoryRouter@1.0.0",
    args: [
      {
        key: "routePrefix",
        value: {
          routePrefix: "forms",
        },
      },
    ],
  },
  {
    key: "forms_with_id",
    title: "Form",
    path: "/forms/:formId",
    public: false,
    roles: ["USER"],
    componentFqn: "core.ReactoryRouter@1.0.0",
    args: [
      {
        key: "routePrefix",
        value: {
          routePrefix: "forms",
        },
      },
    ],
  },

  {
    key: "forms",
    title: "Reactory Forms",
    path: "/forms/*",
    public: false,
    roles: ["USER"],
    componentFqn: "core.ReactoryRouter@1.0.0",
    args: [
      {
        key: "routePrefix",
        value: {
          routePrefix: "forms",
        },
      },
    ],
  },
  // --------------------
  // Content Management
  // --------------------
  {
    key: "content-management",
    title: "Content Management",
    path: "/content",
    exact: true,
    public: false,
    roles: ["CONTENT-EDITOR", "ADMIN", "DEVELOPER"],
    componentFqn: "core.ContentManagementPage@1.0.0",
  },
  {
    key: "content-management-wildcard",
    title: "Content Management",
    path: "/content/:slug",
    exact: false,
    public: false,
    roles: ["CONTENT-EDITOR", "ADMIN", "DEVELOPER"],
    componentFqn: "core.StaticContent@1.0.0",
    componentProps: {
      slugSource: "route",
      slugSourceProps: {
        paramId: "slug",
      },
    },
  },

  // --------------------
  // Artifacts: pages built from content, forms and components. One that is
  // published with a route of its own adds that route at runtime.
  // --------------------
  ...artifactroutes,

  {
    key: "data-graphiql",
    title: "GraphQL Editor",
    path: "/data/graphiql/*",
    exact: false,
    public: false,
    roles: ["DEVELOPER", "ADMIN"],
    componentFqn: "core.GraphQLEditor@1.0.0",
  },
  {
    key: "data-sql-editor",
    title: "SQL Query Editor",
    path: "/data/sql-editor/*",
    exact: false,
    public: false,
    roles: ["DEVELOPER", "ADMIN"],
    // Purpose-built component registered by the reactory-core client plugin.
    // Replaces core.SQLQueryForm@1.0.0 (ReactoryForm-based).
    componentFqn: "core.SQLQueryEditor@1.0.0",
  },

  // --------------------
  // Chrome Browser Bridge: the pairing overview and one session view.
  // The overview lists paired Chrome sessions; the session page is the
  // session-specific surface (tab from ?tab=). `CHROME_USER` is the narrow
  // role that grants the chrome_* tools without the broader developer roles.
  // --------------------
  {
    key: "reactor-chrome-bridge",
    title: "Chrome Browser Bridge",
    path: "/reactor/chrome",
    exact: true,
    public: false,
    roles: ["ADMIN", "DEVELOPER", "CHROME_USER"],
    componentFqn: "core.ChromeBridgePage@1.0.0",
  },
  {
    key: "reactor-chrome-bridge-session",
    title: "Chrome Session",
    path: "/reactor/chrome/:sessionId",
    exact: true,
    public: false,
    roles: ["ADMIN", "DEVELOPER", "CHROME_USER"],
    componentFqn: "core.ChromeBridgeSessionPage@1.0.0",
    componentProps: {
      sessionId: "${route.sessionId}",
    },
  },
  {
    key: "reactor",
    title: "Reactory Reactor",
    path: "/reactor/chat/*",
    exact: false,
    public: false,
    roles: ["USER"],
    componentFqn: "reactor.ReactorChat@1.0.0",
  },
  {
    key: "reactor-projects",
    title: "Reactor Projects",
    path: "/reactor/projects",
    exact: true,
    public: false,
    roles: ["USER", "DEVELOPER", "ADMIN"],
    componentFqn: "reactor.ReactorProjectsHome@1.0.0",
  },
  {
    key: "reactor-project-detail",
    title: "Reactor Project Details",
    path: "/reactor/project/:id",
    exact: false,
    public: false,
    roles: ["USER", "DEVELOPER", "ADMIN"],
    componentFqn: "reactor.ReactorProjectHome@1.0.0",
    componentProps: {
      id: "${route.id}",
      serviceId: "${route.id}",
      name: "${route.id}",
    },
  },
  {
    key: "reactor-projects-detail",
    title: "Reactor Project Details",
    path: "/reactor/projects/:id",
    exact: false,
    public: false,
    roles: ["USER", "DEVELOPER", "ADMIN"],
    componentFqn: "reactor.ReactorProjectHome@1.0.0",
    componentProps: {
      id: "${route.id}",
      serviceId: "${route.id}",
      name: "${route.id}",
    },
  },
  {
    key: "reactor-graph-explorer-node",
    title: "Reactory Reactor Graph Explorer Node",
    path: "/reactor/graph/:projectId?/:nodeId?",
    exact: true,
    public: false,
    roles: ["USER"],
    componentFqn: "core.GraphExplorer@1.0.0",
    componentProps: {
      projectId: "${route?.projectId}",
      nodeId: "${route?.nodeId}",
    },
  },
  // The left-nav "Reactor" group links to /reactor/ai/providers and
  // /reactor/ai/models (see menus/main.ts). Both components were only bound
  // under /admin/ai/*, so those menu items landed on "No route matched".
  {
    key: "reactor-ai-providers",
    title: "AI Providers",
    path: "/reactor/ai/providers",
    exact: true,
    public: false,
    roles: ["USER", "DEVELOPER", "ADMIN"],
    componentFqn: "reactor.AiProvidersGrid@1.0.0",
  },
  {
    key: "reactor-ai-models",
    title: "AI Models",
    path: "/reactor/ai/models",
    exact: true,
    public: false,
    roles: ["USER", "DEVELOPER", "ADMIN"],
    componentFqn: "reactor.AiModelsGrid@1.0.0",
  },
  {
    key: "admin-ai-budgets",
    title: "AI Usage Budgets",
    path: "/admin/ai/budgets",
    exact: true,
    public: false,
    roles: ["ADMIN", "SUPERADMIN", "DEVELOPER"],
    componentFqn: "reactor.UserBudgetAdminForm@1.0.0",
  },
  {
    key: "admin-ai-providers",
    title: "AI Providers (Admin)",
    path: "/admin/ai/providers",
    exact: true,
    public: false,
    roles: ["ADMIN", "SUPERADMIN", "DEVELOPER"],
    componentFqn: "reactor.AiProvidersGrid@1.0.0",
  },
  {
    key: "admin-ai-models",
    title: "AI Models (Admin)",
    path: "/admin/ai/models",
    exact: true,
    public: false,
    roles: ["ADMIN", "SUPERADMIN", "DEVELOPER"],
    componentFqn: "reactor.AiModelsGrid@1.0.0",
  },
  {
    key: "admin-ai-usage-by-user",
    title: "AI Usage Dashboard (Admin)",
    path: "/admin/ai/usage/:userId",
    exact: true,
    public: false,
    roles: ["ADMIN", "SUPERADMIN", "DEVELOPER"],
    componentFqn: "reactor.UsageDashboardForm@1.0.0",
    componentProps: {
      userId: "${route.userId}",
    },
  },
  {
    key: "admin-ai-usage-landing",
    title: "AI Usage Dashboard (Admin)",
    path: "/admin/ai/usage",
    exact: true,
    public: false,
    roles: ["ADMIN", "SUPERADMIN", "DEVELOPER"],
    componentFqn: "reactor.UsageDashboardForm@1.0.0",
  },
  {
    key: "profile-ai-usage",
    title: "My AI Usage",
    path: "/profile/usage",
    exact: true,
    public: false,
    roles: ["USER"],
    componentFqn: "reactor.UsageDashboardForm@1.0.0",
    // `scope: 'self'` tells the dashboard widget to derive the viewer's id from
    // the ApiStatus payload (`reactory.getUser().loggedIn.user.id`). The previous
    // `${reactory.user.id}` binding was never resolvable — `processTemplateStrings`
    // only exposes `{ route, location, query }` — and the top-level `id` on the
    // API status is the application id, not the user id.
    componentProps: {
      scope: "self",
    },
  },
  {
    key: "profile-ai-budget",
    title: "My AI Budget",
    path: "/profile/budget",
    exact: true,
    public: false,
    roles: ["USER"],
    componentFqn: "reactor.UserBudgetAdminForm@1.0.0",
    // `scope: 'self'` renders the read-only personal budget view. It reads
    // `ReactorUserUsageStatus` (available to every authenticated user); the
    // admin overview query and the mutations are admin-gated and are not called.
    componentProps: {
      scope: "self",
    },
  },
  {
    key: "organizations",
    title: "Organizations List",
    path: "/organizations/",
    exact: true,
    public: true,
    roles: ["ADMIN"],
    componentFqn: "reactory.ApplicationOrganizationsPanel@1.0.0",
  },
  // ORG-015: entry points for the organization management surface delivered by
  // ORG-010/011/013 (components registered by the reactory-core
  // `organization-management` plugin as `reactory.Organization*Panel/Page@1.0.0`).
  // These are *additional* routes: the legacy `organizations` route above is
  // deliberately left untouched and unredirected until ORG-042 retires
  // `reactory.ApplicationOrganizationsPanel@1.0.0`.
  //
  // Ordering matters: `/organizations/manage/create` is listed before
  // `/organizations/manage/:id` so a consumer that resolves routes in
  // declaration order still hits the static segment first. React Router ranks a
  // static segment above a dynamic one independently of order, but that is
  // asserted in `__tests__/organizationRoutes.test.ts` rather than assumed.
  //
  // `roles` stay "ADMIN" and `public` stays false to match the existing
  // organizations route's access boundary — do not widen either.
  //
  // ORG-017: the panels were authored (ORG-010/011) against the legacy URL shape
  // `/organizations/<id>` — the list navigates to `/organizations/${id}`, the
  // create page returns to `/organizations/${id}` (and defaults its back-link to
  // `/organizations`), and the detail panel navigates back to `/organizations`.
  // ORG-016 makes those targets serialisable props (`basePath`, `listRoute`) with
  // the legacy defaults preserved, so this surface can be pointed at the
  // `/organizations/manage` prefix it is actually mounted on. Before ORG-016
  // lands the props are simply ignored, which is why this change is safe to
  // merge in either order.
  //
  // Do NOT add a `/organizations/:id` route as a shortcut: two URL shapes for
  // the same screen makes ORG-042 (retiring the legacy panel) ambiguous.
  {
    key: "organizations-manage",
    title: "Manage Organizations",
    path: "/organizations/manage/",
    exact: true,
    public: false,
    roles: ["ADMIN"],
    componentFqn: "reactory.OrganizationListPanel@1.0.0",
    // Row clicks resolve against this prefix instead of hardcoded `/organizations`.
    componentProps: { basePath: "/organizations/manage" },
  },
  {
    key: "organizations-manage-create",
    title: "Create Organization",
    path: "/organizations/manage/create",
    exact: true,
    public: false,
    roles: ["ADMIN"],
    componentFqn: "reactory.OrganizationCreatePage@1.0.0",
    // `basePath` builds the post-create redirect; `listRoute` is the back-link
    // target and must match the list route registered above.
    componentProps: { basePath: "/organizations/manage", listRoute: "/organizations/manage" },
  },
  {
    key: "organizations-manage-detail",
    title: "Organization",
    path: "/organizations/manage/:id",
    exact: false,
    public: false,
    roles: ["ADMIN"],
    componentFqn: "reactory.OrganizationDetailPanel@1.0.0",
    // `OrganizationDetailPanel` accepts `id` or `organizationId` and treats `id`
    // as the documented route argument; `${route.id}` is the same substitution
    // form used by `reactor-project-detail` in this file. `listRoute` replaces
    // the panel's hardcoded `/organizations` back-link.
    componentProps: { id: "${route.id}", listRoute: "/organizations/manage" },
  },

  {
    key: "general-support",
    title: "Support Request",
    path: "/support/request",
    exact: true,
    public: false,
    roles: ["USER"],
    componentFqn: "core.SupportForm@1.0.0",
    args: [
      {
        key: "mode",
        value: {
          type: "string",
          mode: "new",
        },
      },
    ],
  },

  {
    key: "my-support-tickets",
    title: "My Open Tickets",
    path: "/support/open",
    exact: true,
    public: false,
    roles: ["USER"],
    componentFqn: "core.SupportTickets@1.0.0",
    // The route's intent, declared rather than implied: the default view is
    // every ticket except closed ones. `ReactoryMySupportTickets` also applies
    // this as the server-side default, so the query is correct even before the
    // UI/route props are available. Explicit status filters still win.
    componentProps: {
      defaultFilter: {
        excludeClosed: true,
      },
    },
    args: [
      {
        key: "variant",
        value: {
          type: "string",
          variant: "logged_in_user",
        },
      },
    ],
  },

  {
    // Every ticket in the tenant, for support staff. /support/open lists only
    // the caller's own.
    key: "support-tickets-admin",
    title: "All Support Tickets",
    path: "/support/admin",
    exact: true,
    public: false,
    roles: ["ADMIN", "SUPPORT_ADMIN", "SUPPORT"],
    componentFqn: "core.SupportTicketsAdmin@1.0.0",
  },

  {
    // Single ticket, addressed by the ticket reference — the identifier shown in
    // the grids and quoted in support mails.
    //
    // A reference looks like `REACTORY-302016408/20261019/3365961056`: it
    // contains two forward slashes, so `/support/tickets/:reference` would match
    // only the first segment and 404 for every real ticket. The trailing splat
    // captures the remainder of the path, slashes included, and hands it to the
    // form as `ticketReference`.
    key: SUPPORT_TICKET_DETAILS_ROUTE_KEY,
    title: "Support Ticket",
    path: SUPPORT_TICKET_DETAILS_ROUTE_PATH,
    exact: true,
    public: false,
    roles: ["USER", "ADMIN", "SUPPORT_ADMIN", "SUPPORT"],
    componentFqn: SUPPORT_TICKET_DETAILS_FORM_ID,
    componentProps: {
      [SUPPORT_TICKET_REFERENCE_PROP]: `\${route['${SUPPORT_TICKET_REFERENCE_PARAM}']}`,
    },
  },

  {
    key: "workflows-registry-management",
    title: "Workflows Registry Management",
    path: "/workflows/registry",
    exact: true,
    public: false,
    roles: ["ADMIN", "WORKFLOW_ADMIN", "WORKFLOW_OPERATOR"],
    componentFqn: "core.WorkflowRegistryManagement@1.0.0",
  },

  {
    key: "workflow-details-page",
    title: "Workflow Details",
    path: "/workflows/registry/:workflowId",
    exact: true,
    public: false,
    roles: ["ADMIN", "WORKFLOW_ADMIN", "WORKFLOW_OPERATOR"],
    componentFqn: "core.WorkflowDetails@1.0.0",
    componentProps: {
      workflowId: "${route.workflowId}",
    },
  },

  {
    key: "workflows-operations-dashboard",
    title: "Workflows Operations Dashboard",
    path: "/workflows/operation-dashboard",
    exact: true,
    public: false,
    roles: ["ADMIN", "WORKFLOW_ADMIN", "WORKFLOW_OPERATOR"],
    componentFqn: "core.WorkflowOperationsDashboard@1.0.0",
  },

  {
    key: "admin-workflow-editor",
    title: "Admin Workflow",
    path: "/workflows/editor",
    exact: true,
    public: false,
    roles: ["ADMIN", "WORKFLOW_ADMIN", "WORKFLOW_OPERATOR"],
    componentFqn: "core.WorkflowDesigner@1.0.0",
    componentProps: {
      workflowId: "${route.workflowId}",
    },
  },

  // Workflow Programmes explorer (`core.WorkflowProgrammeExplorer@1.0.0`,
  // shipped by reactory-pwa-client PR #204).
  //
  // USER is deliberately in the roles: the `programme(programmeId)` /
  // `programmes(...)` queries carry no `@auth` directive, read access is decided
  // in `WorkflowProgrammeService.authoriseRead` (the owner — any signed-in user
  // — or an administrative role). The ADMIN/WORKFLOW_* - only roles of the
  // routes above would hide the page from an ordinary programme owner.
  //
  // These two routes were reached by runtime means only (addApplicationRoute),
  // which does not survive a reseed of the desired-state config; they are the
  // source of truth from here on.
  {
    key: "workflows-programmes",
    title: "Workflow Programmes",
    path: "/workflows/programmes",
    exact: true,
    public: false,
    roles: ["USER", "ADMIN", "WORKFLOW_ADMIN", "WORKFLOW_OPERATOR"],
    componentFqn: "core.WorkflowProgrammeExplorer@1.0.0",
  },

  {
    key: "workflow-programme-detail",
    title: "Workflow Programme",
    path: "/workflows/programmes/:programmeId",
    exact: true,
    public: false,
    roles: ["USER", "ADMIN", "WORKFLOW_ADMIN", "WORKFLOW_OPERATOR"],
    componentFqn: "core.WorkflowProgrammeExplorer@1.0.0",
    componentProps: {
      programmeId: "${route.programmeId}",
    },
  },
  // Communicator email-template editor (communicator.EmailTemplates@1.0.0).
  // Opt-in per client; see the note on the export in defaultRoutes.
  communicatortemplatesroute,
];

// Code Cosmos (the 3D system navigator) in an iframe, only when
// REACTORY_NAVIGATOR_URL is set. See helpers/codeCosmos.
const codeCosmos = codeCosmosLocation();
if (codeCosmos) {
  routes.push(codeCosmosRoute(codeCosmos));
}


// staticContentMappings.forEach((mapping) => {
//   routes.push({
//     ...mapping,
//     componentFqn: 'core.StaticContent@1.0.0'
//   });
// });

export default routes;
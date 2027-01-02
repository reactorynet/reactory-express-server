
import Reactory from '@reactorynet/reactory-core';
import { codeCosmosLocation, codeCosmosMenuEntry } from '@reactory/server-core/data/clientConfigs/helpers/codeCosmos';

const MainMenu: Reactory.UX.IReactoryMenuConfig = {
  name: "Main",
  key: "left-nav",
  target: "left-nav",
  roles: ["USER"],
  entries: [
    {
      ordinal: 1,
      title: "reactory:reactory.menu.myapplications",
      link: "/",
      icon: "dashboard",
      roles: ["USER", "ADMIN"],
    },
    {
      ordinal: 2,
      title: "reactory:reactory.menu.reactor",
      link: "/reactor/chat",
      icon: "smart_toy",
      roles: ["DEVELOPER", "ADMIN", "USER"],
      items: [
        {
          ordinal: 1,
          title: "reactory:reactory.menu.reactor-chat",
          link: "/reactor/chat",
          icon: "chat",
          roles: ["USER", "DEVELOPER", "ADMIN"],
        },
        {
          ordinal: 2,
          title: "reactory:reactory.menu.reactor-projects",
          link: "/reactor/projects",
          icon: "account_tree",
          roles: ["USER", "DEVELOPER", "ADMIN"],
        },
        {
          ordinal: 3,
          title: "reactory:reactory.menu.reactor-graph",
          link: "/reactor/graph",
          icon: "brain",
          roles: ["USER", "DEVELOPER", "ADMIN"],
        },
        {
          ordinal: 4,
          title: "reactory:reactory.menu.reactor-ai-providers",
          link: "/reactor/ai/providers",
          icon: "psychology",
          roles: ["USER", "DEVELOPER", "ADMIN"],
        },
        {
          ordinal: 5,
          title: "reactory:reactory.menu.reactor-ai-models",
          link: "/reactor/ai/models",
          icon: "model_training",
          roles: ["USER", "DEVELOPER", "ADMIN"],
        },
        // Only when REACTORY_NAVIGATOR_URL is set (see helpers/codeCosmos).
        ...(codeCosmosLocation() ? [codeCosmosMenuEntry(6)] : []),
        {
          ordinal: 1,
          title: "reactory:reactory.menu.ai-admin-budgets",
          link: "/admin/ai/budgets",
          icon: "account_balance_wallet",
          roles: ["ADMIN", "SUPERADMIN", "DEVELOPER"],
        },
        {
          ordinal: 2,
          title: "reactory:reactory.menu.ai-admin-usage",
          link: "/admin/ai/usage",
          icon: "query_stats",
          roles: ["ADMIN", "SUPERADMIN", "DEVELOPER"],
        },
        {
          ordinal: 9,
          title: "reactory:reactory.menu.my-ai-usage",
          link: "/profile/usage",
          icon: "speed",
          roles: ["USER"],
        },
        {
          ordinal: 10,
          title: "reactory:reactory.menu.my-ai-budget",
          link: "/profile/budget",
          icon: "account_balance_wallet",
          roles: ["USER"],
        },
        {
          ordinal: 11,
          title: "reactory:reactory.menu.reactor-chrome-bridge",
          link: "/reactor/chrome",
          icon: "devices",
          roles: ["ADMIN", "DEVELOPER", "CHROME_USER"],
        },
      ],
    },
    {
      ordinal: 3,
      title: "reactory:reactory.menu.documentation",
      link: "/docs/",
      icon: "local_library",
      roles: ["USER"],
      items: [
        {
          ordinal: 1,
          title:
            "reactory:reactory.menu.documentation-development-fundamentals",
          link: "/docs/development-fundamentals",
          icon: "code",
          roles: ["DEVELOPER"],
        },
        {
          ordinal: 2,
          title: "reactory:reactory.menu.documentation-development-server",
          link: "/docs/development-server",
          icon: "dns",
          roles: ["DEVELOPER"],
        },
        {
          ordinal: 3,
          title: "reactory:reactory.menu.documentation-development-client",
          link: "/docs/development-client",
          icon: "widgets",
          roles: ["DEVELOPER"],
        },
        {
          ordinal: 4,
          title: "reactory:reactory.menu.documentation-styling",
          link: "/docs/development-styling",
          icon: "style",
          roles: ["DEVELOPER"],
        },
      ],
    },
    {
      ordinal: 4,
      title: "reactory:reactory.menu.forms",
      link: "/forms/",
      icon: "pages",
      roles: ["USER"],
      items: [
        {
          ordinal: 1,
          title: "reactory:reactory.menu.forms",
          link: "/forms/list",
          icon: "pages",
          roles: ["USER"],
        },
        {
          ordinal: 1,
          title: "reactory:reactory.menu.forms-favourites",
          link: "/forms/favourites",
          icon: "build",
          roles: ["USER"],
        },
        {
          ordinal: 2,
          title: "reactory:reactory.menu.form-editor",
          link: "/forms/editor",
          icon: "edit",
          roles: ["DEVELOPER"],
        },
      ],
    },
    {
      ordinal: 8,
      title: "reactory:reactory.menu.data",
      link: "/data/",
      icon: "code",
      roles: ["DEVELOPER", "ADMIN"],
      items: [
        {
          ordinal: 1,
          title: "reactory:reactory.menu.graphql-editor",
          link: "/data/graphiql/",
          icon: "offline_bolt",
          roles: ["DEVELOPER", "ADMIN"],
        },
        {
          ordinal: 2,
          title: "reactory:reactory.menu.sql-editor",
          link: "/data/sql-editor/",
          icon: "storage",
          roles: ["DEVELOPER", "ADMIN"],
        },
      ],
    },
    {
      ordinal: 96,
      title: "reactory:reactory.menu.workflows",
      link: "/workflows/registry",
      icon: "workflows",
      roles: ["USER"],
      items: [
        {
          ordinal: 1,
          title: "reactory:reactory.menu.workflows-editor",
          link: "/workflows/editor",
          icon: "edit_document",
          roles: ["USER"],
        },
        {
          // Workflow Programmes explorer (core.WorkflowProgrammeExplorer@1.0.0).
          // Same roles as the parent entry and its sibling child: the programme
          // queries carry no `@auth`, read access is owner-or-admin and is
          // decided in WorkflowProgrammeService.authoriseRead.
          //
          // This entry must live here, in the seed config: `synchronizeMenus`
          // replaces a menu's `entries` from config on every server start, so a
          // row pushed straight into the `reactory_menus` collection is lost on
          // the next reconcile.
          //
          // `icon: "hub"` matches the WorkflowCommander's Programmes action.
          // The label is an i18n key like every other entry in this file; the
          // strings for it are added by the reactory-data companion ticket.
          ordinal: 2,
          title: "reactory:reactory.menu.workflows-programmes",
          link: "/workflows/programmes",
          icon: "hub",
          roles: ["USER"],
        },
      ],
    },
    {
      ordinal: 5,
      title: "reactory:reactory.menu.content-management",
      link: "/content",
      icon: "article",
      roles: ["USER", "CONTENT-EDITOR", "ADMIN", "DEVELOPER"],
    },
    {
      ordinal: 5,
      title: "Artifacts",
      link: "/artifacts",
      icon: "web",
      roles: ["USER"],
    },
    {
      ordinal: 6,
      title: "reactory:reactory.menu.profile",
      link: "/profile/",
      icon: "badge",
      roles: ["USER"],
    },
    {
      ordinal: 7,
      title: "reactory:reactory.menu.organizations",
      link: "/organizations/",
      icon: "business",
      roles: ["USER"],
    },
    {
      // ORG-015: entry point for the organization management UI
      // (`reactory.OrganizationListPanel@1.0.0`). Kept as a separate ADMIN-only
      // entry so the legacy `/organizations/` entry above is neither changed nor
      // removed before ORG-042 retires it. The label is an i18n key like every
      // other entry in this file — the string lives with the rest of the
      // `reactory.menu.*` keys.
      ordinal: 91,
      title: "reactory:reactory.menu.organizations-manage",
      link: "/organizations/manage",
      icon: "manage_accounts",
      roles: ["ADMIN"],
    },
    {
      // Same role as the `environment` route.
      ordinal: 92,
      title: "reactory:reactory.menu.environment",
      link: "/environment",
      icon: "tune",
      roles: ["ADMIN"],
    },
    {
      ordinal: 9,
      title: "reactory:reactory.menu.my-comments",
      link: "/my/comments",
      icon: "forum",
      roles: ["USER"],
    },
    {
      // Entry point for the communicator's transactional email-template editor
      // (`communicator.EmailTemplates@1.0.0`, provided by the
      // reactory-communicator plugin submodule). The matching route
      // (`communicator-templates` -> /communicator/templates) has existed since
      // WP-2 and is seeded from `helpers/defaultRoutes`, but with no menu entry
      // the page was unreachable from the UI — the editor could only be opened
      // by typing the URL. Roles mirror the route's: the server enforces
      // COMMUNICATOR_TEMPLATE_VIEW / _ADMIN, and ADMIN is the platform bypass.
      ordinal: 10,
      title: "reactory:reactory.menu.email-templates",
      link: "/communicator/templates",
      icon: "mail",
      roles: [
        "COMMUNICATOR_TEMPLATE_VIEW",
        "COMMUNICATOR_TEMPLATE_ADMIN",
        "ADMIN",
      ],
    },
    {
      // P0-09 (LMS Readiness, decision A5): entry point for the Knowledge Base
      // library (`kb.LibraryHome@1.0.0`), routed by `library-category-home`
      // (/library/...). Mirrors the booktutor left-nav /library entry. The roles
      // are the route's own (USER): booktutor gates its entry on LIBRARY, but
      // that role is neither declared in ./authentication/roles.ts nor provided
      // by reactory-kb, so an entry gated on it would be unreachable here.
      // The label resolves from the client's FALLBACK_TITLES map until the i18n
      // key lands in the reactory locale bundle.
      ordinal: 11,
      title: "reactory:reactory.menu.library",
      link: "/library",
      icon: "book",
      roles: ["USER"],
    },
    {
      ordinal: 94,
      title: "reactory:reactory.menu.support",
      link: "/support/open",
      icon: "help",
      roles: ["USER"],
      items: [
        {
          ordinal: 95,
          title: "reactory:reactory.menu.support-request",
          link: "/support/request",
          icon: "support_agent",
          roles: ["USER"],
        },
        {
          ordinal: 96,
          title: "reactory:reactory.menu.support-all-tickets",
          link: "/support/admin",
          icon: "admin_panel_settings",
          roles: ["ADMIN", "SUPPORT_ADMIN", "SUPPORT"],
        },
      ],
    },
    {
      ordinal: 97,
      title: "reactory:reactory.menu.about-reactory",
      link: "/about/",
      icon: "article",
      roles: ["ANON", "USER"],
    },
  ],
};

export default MainMenu;
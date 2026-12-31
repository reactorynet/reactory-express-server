import Reactory from '@reactorynet/reactory-core';
import ReactoryClient from '@reactory/server-modules/reactory-core/models/ReactoryClient';
import { roles } from '@reactory/server-core/authentication/decorators';
import { resolver, property, query, mutation } from '@reactory/server-core/models/graphql/decorators/resolver'

const getComponentWithFqn = async (fqn: string) => {
  const parts = fqn.split('@');
  const v = parts[1];
  const ns = parts[0].split('.')[0];
  const nm = parts[0].split('.')[1];

  return ClientComponent.find({ nameSpace: ns, name: nm, version: v }).clone();
};


@resolver
export class ReactoryClientResolver {
  resolver: any

  @property("ReactoryClient", "id")
  id(obj: any) {
    if(obj) return obj._id.toString();
    if(obj.id) return obj.id
    return null;
  }

  /** The schema calls it clientKey; the model stores it as `key`. */
  @property("ReactoryClient", "clientKey")
  // eslint-disable-next-line class-methods-use-this
  clientKey(obj: { key?: string; clientKey?: string } | null) {
    return obj?.key ?? obj?.clientKey ?? null;
  }

  @property("ReactoryClient", "users")
  async users(obj: any, args: any, context: Reactory.Server.IReactoryContext) {
    const userService = context.getService<Reactory.Service.IReactoryUserService>("core.UserService@1.0.0");
    const clientId = obj._id || obj.id;
    return userService.getUsersByClientMembership(clientId, args.paging);
  }

  // The two resolvers below annotate `partner` with the *interface*
  // IReactoryClientDocument, not the ReactoryClientDocument class.
  //
  // `emitDecoratorMetadata` is enabled, so tsc serializes a decorated method's
  // parameter types into a `design:paramtypes` reflection call. A class is a
  // value in the type system, so naming one emits a real runtime reference —
  // here `Reactory.Models.ReactoryClientDocument`. The Reactory namespace is
  // ambient (declared in .d.ts, types only) and does not exist at runtime, so
  // simply importing this module threw "Cannot read properties of undefined
  // (reading 'ReactoryClientDocument')", taking down every test suite that
  // pulls in the module registry. Interfaces serialize to `Object` and carry no
  // runtime reference, so never name a declared class in a decorated signature.
  @property("ReactoryClient", "menus")
  menus(partner: Reactory.Models.IReactoryClientDocument, __: any, context: Reactory.Server.IReactoryContext): Promise<Reactory.UX.IReactoryMenuConfig[]> {
    const systemService = context.getService("core.SystemService@1.0.0") as Reactory.Service.IReactorySystemService;
    return systemService.getMenusForClient(partner)
  }

  @property("ReactoryClient", "featureFlags")
  featureFlags(partner: Reactory.Models.IReactoryClientDocument, __: any, context: Reactory.Server.IReactoryContext): Reactory.Server.IReactoryFeatureFlagValue<unknown>[] {
    // Return the feature flags from the client configuration
    if (partner?.featureFlags && Array.isArray(partner.featureFlags)) {
      return partner.featureFlags;
    }
    return [];
  }
  
  @roles(["ADMIN"])
  @query("ReactoryClients")
  async reactoryClients(obj: any, arg: any, context: Reactory.Server.IReactoryContext) {
      const systemService = context.getService<Reactory.Service.IReactorySystemService>("core.SystemService@1.0.0");
      return systemService.getReactoryClients({});
  }

  @roles(["ADMIN"])
  @query("ReactoryClientWithId")
  async clientWithId(obj: any, arg: any, context: Reactory.Server.IReactoryContext) {
      const systemService = context.getService<Reactory.Service.IReactorySystemService>("core.SystemService@1.0.0");
      return systemService.getReactoryClient(arg.id);
  }

  @roles(["ADMIN"])
  @query("ReactoryClientApplicationUsers")
  async clientApplicationUsers(obj: any, args: any, context: Reactory.Server.IReactoryContext) {
    const { clientId, filter, paging } = args;
    const userService = context.getService<Reactory.Service.IReactoryUserService>("core.UserService@1.0.0");
    return userService.getUsersByClientMembership(clientId, paging, filter);
  }

  @roles(["ADMIN"])
  @mutation("ReactoryClientSyncConfig")
  async syncConfig(obj: any, params: { clientKey: string }, context: Reactory.Server.IReactoryContext) {
    // syncClientConfig is one of the model's statics (models/ReactoryClient/statics.ts);
    // the compiled model type does not carry the statics, so the shape is asserted here.
    const clientModel = ReactoryClient as unknown as {
      syncClientConfig?: (
        clientKey: string,
        executionContext?: Reactory.Server.IReactoryContext
      ) => Promise<any>;
    };

    if (typeof clientModel.syncClientConfig !== "function") {
      throw new Error("ReactoryClient.syncClientConfig is not available on this server");
    }

    return clientModel.syncClientConfig(params.clientKey, context);
  }

  @roles(["ADMIN"])
  @mutation("ReactoryClientAddRoute")
  async addRoute(obj: any, params: { clientId: string, route: any }, context: Reactory.Server.IReactoryContext) {
    const systemService = context.getService<Reactory.Service.IReactorySystemService>("core.SystemService@1.0.0");
    return systemService.addRoute(params.clientId, params.route);
  }

  @roles(["ADMIN"])
  @mutation("ReactoryClientUpdateRoute")
  async updateRoute(obj: any, params: { clientId: string, routeId: string, route: any }, context: Reactory.Server.IReactoryContext) {
    const systemService = context.getService<Reactory.Service.IReactorySystemService>("core.SystemService@1.0.0");
    return systemService.updateRoute(params.clientId, params.routeId, params.route);
  }

  @roles(["ADMIN"])
  @mutation("ReactoryClientDeleteRoute")
  async deleteRoute(obj: any, params: { clientId: string, routeId: string }, context: Reactory.Server.IReactoryContext) {
    const systemService = context.getService<Reactory.Service.IReactorySystemService>("core.SystemService@1.0.0");
    return systemService.deleteRoute(params.clientId, params.routeId);
  }

  @roles(["ADMIN"])
  @mutation("ReactoryClientReorderRoutes")
  async reorderRoutes(obj: any, params: { clientId: string, routeIds: string[] }, context: Reactory.Server.IReactoryContext) {
    const systemService = context.getService<Reactory.Service.IReactorySystemService>("core.SystemService@1.0.0");
    return systemService.reorderRoutes(params.clientId, params.routeIds);
  }

  @roles(["ADMIN"])
  @mutation("ReactoryClientUpdateMenus")
  async updateMenus(obj: any, params: { clientId: string, menus: any[] }, context: Reactory.Server.IReactoryContext) {
    const systemService = context.getService<Reactory.Service.IReactorySystemService>("core.SystemService@1.0.0");
    return systemService.updateMenus(params.clientId, params.menus);
  }

  @roles(["ADMIN"])
  @mutation("ReactoryClientUpdateRoles")
  async updateRoles(obj: any, params: { clientId: string, roles: string[] }, context: Reactory.Server.IReactoryContext) {
    const systemService = context.getService<Reactory.Service.IReactorySystemService>("core.SystemService@1.0.0");
    return systemService.updateApplicationRoles(params.clientId, params.roles);
  }

  @roles(["ADMIN"])
  @mutation("ReactoryClientUpdateSettings")
  async updateSettings(obj: any, params: { clientId: string, settings: any[] }, context: Reactory.Server.IReactoryContext) {
    const systemService = context.getService<Reactory.Service.IReactorySystemService>("core.SystemService@1.0.0");
    return systemService.updateSettings(params.clientId, params.settings);
  }

  @roles(["ADMIN"])
  @mutation("ReactoryClientAddFeatureFlag")
  async addFeatureFlag(obj: any, params: { clientId: string, featureFlag: any }, context: Reactory.Server.IReactoryContext) {
    const systemService = context.getService<Reactory.Service.IReactorySystemService>("core.SystemService@1.0.0");
    return systemService.addFeatureFlag(params.clientId, params.featureFlag);
  }

  @roles(["ADMIN"])
  @mutation("ReactoryClientUpdateFeatureFlag")
  async updateFeatureFlag(obj: any, params: { clientId: string, feature: string, featureFlag: any }, context: Reactory.Server.IReactoryContext) {
    const systemService = context.getService<Reactory.Service.IReactorySystemService>("core.SystemService@1.0.0");
    return systemService.updateFeatureFlag(params.clientId, params.feature, params.featureFlag);
  }

  @roles(["ADMIN"])
  @mutation("ReactoryClientDeleteFeatureFlag")
  async deleteFeatureFlag(obj: any, params: { clientId: string, feature: string }, context: Reactory.Server.IReactoryContext) {
    const systemService = context.getService<Reactory.Service.IReactorySystemService>("core.SystemService@1.0.0");
    return systemService.deleteFeatureFlag(params.clientId, params.feature);
  }

  @roles(["ADMIN"])
  @query("ReactoryClientGetThemeCss")
  async getThemeCss(obj: any, params: { themeName: string }, context: Reactory.Server.IReactoryContext) {
    const systemService = context.getService<any>("core.SystemService@1.0.0");
    return systemService.getThemeCss(params.themeName);
  }

  @roles(["ADMIN"])
  @mutation("ReactoryClientSetActiveTheme")
  async setActiveTheme(obj: any, params: { clientId: string, themeName: string }, context: Reactory.Server.IReactoryContext) {
    const systemService = context.getService<any>("core.SystemService@1.0.0");
    return systemService.setActiveTheme(params.clientId, params.themeName);
  }

  @roles(["ADMIN"])
  @mutation("ReactoryClientSaveTheme")
  async saveTheme(obj: any, params: { clientId: string, theme: any }, context: Reactory.Server.IReactoryContext) {
    const systemService = context.getService<any>("core.SystemService@1.0.0");
    return systemService.saveTheme(params.clientId, params.theme);
  }

  @roles(["ADMIN"])
  @mutation("ReactoryClientDeleteTheme")
  async deleteTheme(obj: any, params: { clientId: string, themeName: string }, context: Reactory.Server.IReactoryContext) {
    const systemService = context.getService<any>("core.SystemService@1.0.0");
    return systemService.deleteTheme(params.clientId, params.themeName);
  }

  @roles(["ADMIN"])
  @mutation("ReactoryClientPublishThemeCss")
  async publishThemeCss(obj: any, params: { clientId?: string, themeName: string, cssContent: string }, context: Reactory.Server.IReactoryContext) {
    const systemService = context.getService<any>("core.SystemService@1.0.0");
    return systemService.publishThemeCss(params.themeName, params.cssContent, params.clientId);
  }
}

@resolver
export class ClientComponentResolver {
  resolver: any

  async author(component: any, args: any, context: Reactory.Server.IReactoryContext){
    const { author = null } = component;
    if(author === null) return null;
    const userService: Reactory.Service.IReactoryUserService = context.getService("core.UserService@1.0.0");
    return userService.findUserById(component.author)
  }
}

@resolver
export class ClientRouteResolver {
  resolver: any

  @property("ClientRoute", "id")
  id(route: any) {
    if (route) {
      return route.id || (route._id ? route._id.toString() : route.key);
    }
    return null;
  }

  @property("ClientRoute", "header")
  header(route: any) {
    if (!route || !route.header) return null;
    return typeof route.header.toObject === 'function' ? route.header.toObject() : route.header;
  }

  @property("ClientRoute", "footer")
  footer(route: any) {
    if (!route || !route.footer) return null;
    return typeof route.footer.toObject === 'function' ? route.footer.toObject() : route.footer;
  }

  component(route: any){
    if(!route.componentFqn) {
      return {
        nameSpace: 'core',
        name: 'EmptyComponent',
        version: '1.0.0',
        title: `Component for Route ${route.path} not defined, check settings`,
      };
    }

    return getComponentWithFqn(route.componentFqn);
  }
}

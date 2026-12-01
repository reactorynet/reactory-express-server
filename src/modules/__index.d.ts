// Types for the generated module index. src/modules/__index.ts is written at
// startup from the module configuration, so it is absent in a fresh checkout
// and in CI; this declaration lets modules/index.ts import it statically.
declare const modules: Reactory.Server.IReactoryModule[];
export default modules;

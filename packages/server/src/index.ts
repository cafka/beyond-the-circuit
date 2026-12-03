export { crearApp } from "./app";
export { arrancar } from "./arranque";
export { CONFIG_POR_DEFECTO, validarConfig, type Config } from "./config";
export {
  catalogStartupConfigFromEnvironment,
  createCatalogRuntime,
  type CatalogRuntime,
  type CatalogStartupConfig,
} from "./catalog/startup";

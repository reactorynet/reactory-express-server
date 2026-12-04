'use strict'
// The below import may indicate not found before your first 
// compile / run is done as it is generated at startup based on the configuration.
import * as fs from 'fs';
import generatedModules from './__index';


let resolved: Reactory.Server.IReactoryModule[] = [];
const appRoot = process.env.APPLICATION_ROOT || 'src';
const files = [
  `./${appRoot}/modules/__index.ts`,
  `./${appRoot}/modules/__index.js`,
  `./src/modules/__index.ts`,
  `./src/modules/__index.js`,
  `./app/modules/__index.ts`,
  `./app/modules/__index.js`,
];

const available = require('./available.json');

// Create and export the registry object before loading the generated module
// index. Modules loaded by __index import this file again (an import cycle).
// Under Babel/CommonJS they received a partial export; under Bun's ES modules
// an export default that has not run yet throws "Cannot access 'default'
// before initialization". Exporting first and filling `enabled` afterwards
// gives every importer the same object.
const reactoryModules = {
  available,
  enabled: resolved,
};

export default reactoryModules;

if (files.some(file => fs.existsSync(file))) {
  resolved = generatedModules;
  reactoryModules.enabled = resolved;
}

// The phone app imports the wire protocol from ../../shared (repo
// root), which is outside the Expo project root. Metro refuses to
// resolve files outside the project root unless they are watched, so
// without this config `expo export`/native bundling fails with
// "Unable to resolve module ../../../../shared/protocol" even though
// node tests and tsc resolve it fine.
const { getDefaultConfig } = require('expo/metro-config');
const path = require('path');

const projectRoot = __dirname;
const workspaceRoot = path.resolve(projectRoot, '../..');

const config = getDefaultConfig(projectRoot);
config.watchFolders = [path.resolve(workspaceRoot, 'shared')];
config.resolver.nodeModulesPaths = [
  path.resolve(projectRoot, 'node_modules'),
  path.resolve(workspaceRoot, 'node_modules'),
];

module.exports = config;

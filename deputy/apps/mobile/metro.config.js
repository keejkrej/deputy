const { getDefaultConfig } = require('expo/metro-config')
const path = require('node:path')

const config = getDefaultConfig(__dirname)
// Reuse exactly the validators and approve/skip serializer used on the web.
// Avoid watching the rest of the repository, including any local private data.
config.watchFolders = [
  path.resolve(__dirname, '../web/app/_components'),
  path.resolve(__dirname, '../../agent/lib'),
]
config.resolver.nodeModulesPaths = [path.join(__dirname, 'node_modules')]
module.exports = config

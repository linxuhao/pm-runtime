// dist/mcp.mjs: the pm_* MCP server. Codex starts it with the plugin's folder as cwd.
import { codexHomeOfPlugin, dataDirOf, sessionsDir } from './session'
import { serve } from './mcp'

const root = process.cwd()
const data = process.env.PLUGIN_DATA?.trim() || dataDirOf(root)
serve({ dir: data ? sessionsDir(data) : undefined, codexHome: process.env.CODEX_HOME?.trim() || codexHomeOfPlugin(root) })

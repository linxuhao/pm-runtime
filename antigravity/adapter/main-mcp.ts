// dist/mcp.mjs: the pm_* MCP server for Antigravity.
import { resolveDataDir, sessionsDir } from './session'
import { serve } from './mcp'

const data = resolveDataDir()
serve({ dir: sessionsDir(data) })

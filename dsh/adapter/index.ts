// pm-runtime as a DSH (cordis) plugin. Kept thin: each DSH hook calls one PmRuntime method
// (runtime.ts); the rules live in src/, the core every host shares.
//
// Services: agents, tools and systemPrompt are required. goals (pm_end pauses an active goal)
// and commands (/pm) are used when the profile has them.

import { PmRuntime, isChild, REFUSAL, type Config } from './runtime'

export const name = 'pm-runtime'
export const inject = ['agents', 'tools', 'systemPrompt']

const PM_TOOL = /^pm_[a-z]+$/

export function apply(ctx: any, config: Config = {}) {
  const pm = new PmRuntime({
    config,
    goals: () => ctx.get('goals'),
    warn: line => ctx.logger?.warn?.(line),
  })

  // The root agent gets the pm_* tools (in its own scope: children never see them) and the sections.
  ctx.on('agent/created', ({ agent }: any) => pm.agentCreated(agent))
  ctx.on('agent/pre-step', (payload: any, next: any) => pm.preStep(payload, next))
  ctx.on('agent/request', (payload: any, next: any) => pm.beforeRequest(payload, next))
  ctx.on('tools/post-execute', (exec: any, result: any, next: any) => pm.postExecute(exec, result, next))
  ctx.on('tools/result', (exec: any) => pm.toolResult(exec))
  ctx.on('session/event', (session: any, event: any) => pm.sessionEvent(session, event))
  ctx.on('subagent/start', (info: any) => pm.subagentStart(info))
  ctx.on('subagent/end', (info: any) => void pm.subagentEnd(info))
  // A pm_end proposal pauses an active goal here, once the step's other calls (update_goal) ran.
  ctx.on('agent/turn-stopping', (payload: any) => pm.turnStopping(payload))
  // Belt and braces: a child that somehow sees a pm_* tool is refused before it runs.
  ctx.tools.guard((exec: any) => (PM_TOOL.test(exec.name) && exec.agent && isChild(exec.agent.session) ? REFUSAL : undefined))

  // /pm, once the profile's command registry is there (cordis has no optional inject).
  ctx.inject(['commands'], (sub: any) => {
    sub.commands.register({
      name: 'pm',
      description: 'pm-runtime: status · decide <text> · answer <id> <text> · end [summary] · doctor',
      input: { hint: 'status | decide <text> | answer <id> <text> | end [summary] | doctor' },
      handler: (invocation: any) => pm.command(invocation),
    })
  })
  return pm
}

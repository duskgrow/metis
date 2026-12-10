export const name = 'metis-base'

export interface MetisBaseConfig {
  readonly brandName?: string
  readonly personaNote?: string
}

export function apply(ctx: Record<string, any>, config: MetisBaseConfig = {}): void {
  const brandName = config.brandName ?? 'Metis'
  const personaNote = config.personaNote?.trim()

  if (typeof ctx.inject === 'function') {
    ctx.inject(['systemPrompt'], (spCtx: Record<string, any>) => {
      if (typeof spCtx.systemPrompt?.section === 'function') {
        const lines = [
          `You are running inside ${brandName}, a personal multi-machine agent platform built on DeepSeek Harness.`,
        ]
        if (personaNote) lines.push(personaNote)
        spCtx.effect?.(() =>
          spCtx.systemPrompt.section('metis-identity', {
            content: lines.join('\n'),
          }),
        )
      }
    })
  }
}

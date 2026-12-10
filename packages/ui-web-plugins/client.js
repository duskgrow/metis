const FACTORY_ID = '@metis/ui-web-plugins'

function metisClientFactory(require) {
  const React = require('react')

  function MetisStatusBadge() {
    return React.createElement(
      'div',
      {
        className: 'metis-brand-pill',
        style: {
          display: 'inline-flex',
          alignItems: 'center',
          gap: '6px',
          padding: '2px 8px',
          borderRadius: '999px',
          fontSize: '11px',
          fontWeight: 600,
          color: 'var(--dsw-alias-text-secondary, #64748b)',
          border: '1px solid var(--dsw-alias-border-subtle, rgba(148,163,184,0.3))',
        },
      },
      'Metis',
    )
  }

  return {
    name: 'metis-ui-brand',
    inject: ['slots'],
    apply(ctx) {
      ctx.slots.inject('conversation.composer.dock', () =>
        ctx.slots.register('conversation.composer.dock', {
          id: 'metis-brand-pill',
          order: 900,
          component: MetisStatusBadge,
        }),
      )
    },
  }
}

if (typeof globalThis.__ModuleLoader__?.register === 'function') {
  globalThis.__ModuleLoader__.register(FACTORY_ID, metisClientFactory)
}

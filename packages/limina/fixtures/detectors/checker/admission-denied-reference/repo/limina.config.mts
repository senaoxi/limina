export default {
  regions: { checkers: { tsc: { include: ['tsconfig.json'] } } },
  graph: {
    rules: [
      {
        from: 'tsconfig.a.json',
        deny: {
          refs: [{ path: 'tsconfig.b.json', reason: 'Private provider' }],
        },
      },
    ],
  },
  pipelines: { detector: ['checker:build'] },
};

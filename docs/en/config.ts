import pkg from 'limina/package.json' with { type: 'json' };
import type { DefaultTheme, LocaleSpecificConfig } from 'vitepress';
import { resolveCommitId } from '../.vitepress/build-metadata';

const commitId = resolveCommitId();
const footerMessage = commitId
  ? `Released under the MIT License. (${commitId})`
  : 'Released under the MIT License. (dev)';

const sidebar: DefaultTheme.SidebarItem[] = [
  {
    text: 'Get started',
    items: [
      {
        text: 'When to use Limina',
        link: '/why',
      },
      {
        text: 'Try a small project',
        link: '/getting-started',
      },
      {
        text: 'Add to an existing project',
        link: '/existing-project',
      },
      {
        text: 'Read a check report',
        link: '/built-in-tasks',
      },
      {
        text: 'Troubleshoot a failure',
        link: '/troubleshooting',
      },
    ],
  },
  {
    text: 'Common tasks',
    items: [
      {
        text: 'Run locally and in CI',
        link: '/workflows',
      },
      {
        text: 'Separate app and script configs',
        link: '/concepts',
      },
      {
        text: 'Checkers and frameworks',
        link: '/config/checkers',
      },
      {
        text: 'Check imports between packages',
        link: '/monorepo-constraints',
      },
      {
        text: 'Build and check a package',
        link: '/build-and-package',
      },
    ],
  },
  {
    text: 'Project references',
    collapsed: true,
    items: [
      {
        text: 'Trace an import to a reference',
        link: '/import-resolution-to-declaration-build-graph',
      },
      {
        text: 'Resolve reference cycles',
        link: '/why-import-is-not-references',
      },
    ],
  },
  {
    text: 'Configuration and CLI',
    items: [
      {
        text: 'Which config should I edit?',
        link: '/config/',
      },
      {
        text: 'CLI reference',
        link: '/cli',
      },
      {
        text: 'Config files and defaults',
        link: '/config/config-file',
      },
      {
        text: 'Select packages and directories',
        link: '/config/regions',
      },
      {
        text: 'Required checker coverage',
        link: '/config/source-boundary',
      },
      {
        text: 'Imports and dependencies',
        link: '/config/source-checks',
      },
      {
        text: 'Dependency rules',
        link: '/config/graph-rules',
      },
      {
        text: 'Exceptions and ancestor entries',
        link: '/config/proof-allowlist',
      },
      {
        text: 'Pipelines',
        link: '/config/pipelines',
      },
      {
        text: 'Concurrency',
        link: '/config/execution',
      },
      {
        text: 'Package checks',
        link: '/config/package-checks',
      },
      {
        text: 'Release checks',
        link: '/config/release-checks',
      },
    ],
  },
];

const config: LocaleSpecificConfig<DefaultTheme.Config> & {
  label: string;
} = {
  label: 'English',
  lang: 'en-US',
  title: 'Limina',
  description: 'TypeScript project graph and architecture governance',
  themeConfig: {
    nav: [
      {
        text: 'Guide',
        link: '/getting-started',
      },
      {
        text: 'Config',
        link: '/config/',
      },
      {
        text: 'CLI',
        link: '/cli',
      },
      {
        text: 'Evals',
        link: '/evals',
      },
      {
        text: pkg.version,
        items: [
          {
            text: 'Changelog',
            link: 'https://github.com/senaoxi/limina/blob/main/packages/limina/CHANGELOG.md',
          },
          {
            text: 'Contributing',
            link: 'https://github.com/senaoxi/limina/blob/main/CONTRIBUTING.md',
          },
        ],
      },
    ],
    sidebar,
    footer: {
      message: footerMessage,
      copyright: 'Copyright © 2026-present Limina contributors',
    },
  },
};

export default config;

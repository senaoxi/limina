import pkg from 'limina/package.json' with { type: 'json' };
import type { DefaultTheme, LocaleSpecificConfig } from 'vitepress';
import { resolveCommitId } from '../.vitepress/build-metadata';

const commitId = resolveCommitId();
const footerMessage = commitId
  ? `依据 MIT 许可证发布（${commitId}）。`
  : '依据 MIT 许可证发布（开发版）。';

const sidebar: DefaultTheme.SidebarItem[] = [
  {
    text: '开始使用',
    items: [
      {
        text: 'Limina 能帮我做什么',
        link: '/zh/why',
      },
      {
        text: '快速开始',
        link: '/zh/getting-started',
      },
      {
        text: '接入已有项目',
        link: '/zh/existing-project',
      },
      {
        text: '读懂检查报告',
        link: '/zh/built-in-tasks',
      },
      {
        text: '按报错排查问题',
        link: '/zh/troubleshooting',
      },
    ],
  },
  {
    text: '按场景使用',
    items: [
      {
        text: '在本地和 CI 运行检查',
        link: '/zh/workflows',
      },
      {
        text: '分开检查应用和脚本',
        link: '/zh/concepts',
      },
      {
        text: '选择检查器和接入框架',
        link: '/zh/config/checkers',
      },
      {
        text: '检查跨包导入',
        link: '/zh/monorepo-constraints',
      },
      {
        text: '构建和检查发布包',
        link: '/zh/build-and-package',
      },
    ],
  },
  {
    text: '排查项目引用',
    collapsed: true,
    items: [
      {
        text: '追踪导入和项目引用',
        link: '/zh/import-resolution-to-declaration-build-graph',
      },
      {
        text: '解决项目引用循环',
        link: '/zh/why-import-is-not-references',
      },
    ],
  },
  {
    text: '配置与命令',
    items: [
      {
        text: '我该改哪份配置？',
        link: '/zh/config/',
      },
      {
        text: '命令行参考',
        link: '/zh/cli',
      },
      {
        text: '配置文件与默认值',
        link: '/zh/config/config-file',
      },
      {
        text: '选择包和子目录',
        link: '/zh/config/regions',
      },
      {
        text: '必须覆盖的文件',
        link: '/zh/config/source-boundary',
      },
      {
        text: '检查导入和依赖声明',
        link: '/zh/config/source-checks',
      },
      {
        text: '限制依赖方向',
        link: '/zh/config/graph-rules',
      },
      {
        text: '覆盖例外和入口祖先约束',
        link: '/zh/config/proof-allowlist',
      },
      {
        text: '组合多个检查步骤',
        link: '/zh/config/pipelines',
      },
      {
        text: '调整并发数',
        link: '/zh/config/execution',
      },
      {
        text: '包入口和类型检查',
        link: '/zh/config/package-checks',
      },
      {
        text: '发布内容检查',
        link: '/zh/config/release-checks',
      },
    ],
  },
];

const config: LocaleSpecificConfig<DefaultTheme.Config> & {
  label: string;
  link: string;
} = {
  label: '简体中文',
  lang: 'zh-CN',
  link: '/zh/',
  title: 'Limina',
  description: '支持单包项目与工作区的 TypeScript 项目图与架构治理命令行工具。',
  themeConfig: {
    nav: [
      {
        text: '指南',
        link: '/zh/getting-started',
      },
      {
        text: '配置',
        link: '/zh/config/',
      },
      {
        text: '命令行',
        link: '/zh/cli',
      },
      {
        text: '评测',
        link: '/zh/evals',
      },
      {
        text: pkg.version,
        items: [
          {
            text: '更新日志',
            link: 'https://github.com/senaoxi/limina/blob/main/packages/limina/CHANGELOG.md',
          },
          {
            text: '参与贡献',
            link: 'https://github.com/senaoxi/limina/blob/main/CONTRIBUTING.md',
          },
        ],
      },
    ],
    sidebar,
    footer: {
      message: footerMessage,
      copyright: '版权所有 © 2026 至今 Limina 贡献者',
    },
    docFooter: {
      prev: '上一页',
      next: '下一页',
    },
    outline: {
      label: '页面导航',
      level: [2, 3],
    },
    lastUpdated: {
      text: '最后更新于',
    },
    langMenuLabel: '多语言',
    returnToTopLabel: '回到顶部',
    sidebarMenuLabel: '菜单',
    darkModeSwitchLabel: '主题',
    lightModeSwitchTitle: '切换到浅色模式',
    darkModeSwitchTitle: '切换到深色模式',
    skipToContentLabel: '跳转到内容',
    notFound: {
      title: '未找到页面',
      quote: '请检查地址，或返回首页继续浏览。',
      linkLabel: '前往中文首页',
      linkText: '返回首页',
    },
  },
};

export default config;

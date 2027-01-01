import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { loadEnv, type ConfigEnv, type PreviewServer, type UserConfig, type ViteDevServer } from 'vite';
import react from '@vitejs/plugin-react';
import { commandPinyinPlugin } from './dev/pinyin/commandPinyinPlugin.mjs';
import { traditionalLocalePlugin } from './dev/i18n/traditionalLocalePlugin.mjs';
import { webSourcePlugin } from './dev/sources/webSourcePlugin.mjs';
import { icuFoliaDataPlugin } from './dev/icuFolia/icuFoliaDataPlugin.mjs';
import { nebbiaStrokesPlugin } from './dev/nebbia/nebbiaStrokesPlugin.mjs';
import { normalizeBuildCommit, resolveBuildKind, resolveBuildRepo, resolveDevBuildKindOverride } from './dev/build/buildIdentity.mjs';
import { prepareAiRoute } from './dev/ai/aiProxyRouting.mjs';
import { lyricFallbackPlatformsPlugin, lyricFallbackStampPlugin, resolveLyricFallbackPlatforms } from './dev/build/lyricFallbackPlatforms.mjs';
import { contributorAvatars } from './dev/build/contributorAvatars.mjs';
import { readContributors } from './dev/build/contributors.mjs';
import { devLyricProxyPlugin } from './dev/lyricRelay/devLyricProxyPlugin.mjs';
import { LYRIC_FALLBACK_PLATFORMS } from './shared/lyricRelay.mjs';
import { VitePWA } from 'vite-plugin-pwa';
import { execSync } from 'child_process';
import { createHash } from 'crypto';
import fs from 'fs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const claudeFolder = path.join(__dirname, '.claude');

// 本 Fork 的版本号:根目录 FORK_VERSION 的第一行,格式不对就当没有(设置页不显示)
const readForkVersion = (): string => {
  try {
    const value = fs.readFileSync(path.resolve(__dirname, 'FORK_VERSION'), 'utf-8').split(/\r?\n/)[0].trim();
    return /^\d+\.\d+\.\d+$/.test(value) ? value : '';
  } catch {
    return '';
  }
};

const LYRIC_PROXY_CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,OPTIONS,PATCH,DELETE,POST,PUT',
  'Access-Control-Allow-Headers': [
    'X-CSRF-Token',
    'X-Requested-With',
    'Accept',
    'Accept-Version',
    'Content-Length',
    'Content-MD5',
    'Content-Type',
    'Date',
    'X-Api-Version',
    'KG-Rec',
    'KG-RC',
    'KG-CLIENTTIMEMS',
    'mid',
    'x-router',
  ].join(', '),
};

const LYRIC_PROXY_IGNORED_FORWARD_HEADERS = ['host', 'connection', 'content-length', 'origin', 'referer'];

function isAllowedLyricProxyHost(hostname: string): boolean {
  return hostname === 'qq.com' || hostname.endsWith('.qq.com') ||
    hostname === 'y.gtimg.cn' ||
    hostname === 'kugou.com' || hostname.endsWith('.kugou.com') ||
    hostname === 'kgimg.com' || hostname.endsWith('.kgimg.com');
}

function setLyricProxyCorsHeaders(res: import('http').ServerResponse): void {
  Object.entries(LYRIC_PROXY_CORS_HEADERS).forEach(([key, value]) => {
    res.setHeader(key, value);
  });
}

function sendLyricProxyJson(res: import('http').ServerResponse, statusCode: number, body: unknown): void {
  setLyricProxyCorsHeaders(res);
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(body));
}

function readDevRequestBody(req: import('http').IncomingMessage): Promise<Uint8Array<ArrayBuffer>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on('end', () => resolve(new Uint8Array(Buffer.concat(chunks))));
    req.on('error', reject);
  });
}

// 歌词跨域代理。线上部署由 api/lyric-proxy 的无服务函数提供;本地的开发服务器和 `vite preview`
// 都没有那个函数,所以两处都挂同一个中间件(预览服务器用于服务器本机部署的打包版)。
const lyricProxyMiddleware = async (
  req: import('http').IncomingMessage,
  res: import('http').ServerResponse,
  next: () => void,
) => {
  const requestUrl = new URL(req.url ?? '/', 'http://localhost');
  if (requestUrl.pathname !== '/api/lyric-proxy') {
    next();
    return;
  }

  if (req.method === 'OPTIONS') {
    setLyricProxyCorsHeaders(res);
    res.statusCode = 200;
    res.end();
    return;
  }

  const targetUrlStr = requestUrl.searchParams.get('url');
  if (!targetUrlStr) {
    sendLyricProxyJson(res, 400, { error: 'Missing url parameter' });
    return;
  }

  try {
    const targetUrl = new URL(targetUrlStr);
    if (!isAllowedLyricProxyHost(targetUrl.hostname)) {
      sendLyricProxyJson(res, 403, { error: 'Forbidden: Domain not allowed' });
      return;
    }

    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      if (!LYRIC_PROXY_IGNORED_FORWARD_HEADERS.includes(key.toLowerCase()) && value) {
        headers.set(key, Array.isArray(value) ? value.join(', ') : value);
      }
    }

    const hasBody = ['POST', 'PUT', 'PATCH'].includes(req.method ?? '');
    const response = await fetch(targetUrl.toString(), {
      method: req.method,
      headers,
      body: hasBody ? await readDevRequestBody(req) : undefined,
    });

    setLyricProxyCorsHeaders(res);

    res.statusCode = response.status;
    res.statusMessage = response.statusText;
    const contentType = response.headers.get('content-type');
    if (contentType) {
      res.setHeader('Content-Type', contentType);
    }

    const buffer = Buffer.from(await response.arrayBuffer());
    res.end(buffer);
  } catch (error) {
    console.error('Vite lyric proxy request failed:', error);
    sendLyricProxyJson(res, 500, { error: 'Proxy request failed', details: String(error) });
  }
};

function previewLyricProxyPlugin() {
  return {
    name: 'folia-preview-lyric-proxy',
    apply: 'serve' as const,
    configurePreviewServer(server: PreviewServer) {
      server.middlewares.use(lyricProxyMiddleware);
    },
  };
}

// AI 接口(主题生成、歌词分段)。线上部署由 api/ 下的无服务函数提供,自托管的 `vite dev` / `vite preview`
// 没有它们,这里把同一批函数挂到开发与预览服务器上。函数读的是 process.env,而 Vite 默认不会把 .env.local 里
// 非 VITE_ 开头的变量放进去,所以在配置里补上(Key 只留在服务器进程里,不会进前端包)。
const AI_ENV_KEYS = ['GEMINI_API_KEY', 'OPENAI_API_KEY', 'OPENAI_API_URL', 'OPENAI_API_MODEL', 'OPENAI_API_TEMPERATURE'];
const AI_BODY_LIMIT_BYTES = 256 * 1024;
// 站点对外开放时没有鉴权,给 AI 接口加个全局限流,免得 Key 被人刷光
const AI_RATE_LIMIT_PER_MINUTE = 30;
const aiRequestTimes: number[] = [];

type AiRoute = { style: 'node' | 'edge'; file: string };
const AI_ROUTES: Record<string, AiRoute> = {
  '/api/generate-theme': { style: 'node', file: 'generate-theme.js' },
  '/api/generate-theme_openai': { style: 'edge', file: 'generate-theme_openai.js' },
  '/api/segment-lyrics': { style: 'edge', file: 'segment-lyrics.js' },
};

function loadAiEnv(mode: string): void {
  const env = loadEnv(mode, __dirname, '');
  for (const key of AI_ENV_KEYS) {
    if (!process.env[key] && env[key]) process.env[key] = env[key];
  }
}

function readLimitedBody(req: import('http').IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > AI_BODY_LIMIT_BYTES) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

const aiProxyMiddleware = async (
  req: import('http').IncomingMessage,
  res: import('http').ServerResponse,
  next: () => void,
) => {
  const requestUrl = new URL(req.url ?? '/', 'http://localhost');
  const route = AI_ROUTES[requestUrl.pathname];
  if (!route || req.method !== 'POST') {
    next();
    return;
  }

  const now = Date.now();
  while (aiRequestTimes.length > 0 && now - aiRequestTimes[0] > 60_000) aiRequestTimes.shift();
  if (aiRequestTimes.length >= AI_RATE_LIMIT_PER_MINUTE) {
    sendLyricProxyJson(res, 429, { error: 'Too many AI requests, try again in a minute.' });
    return;
  }
  aiRequestTimes.push(now);

  try {
    // 境外 AI 服务的网络路径要看当下代理的状态(TUN / 系统代理 / 都没开),每次请求前探测
    const aiRoute = await prepareAiRoute();
    if (!aiRoute.reachable && requestUrl.pathname === '/api/generate-theme') {
      // Gemini 在境外:直连和代理都不通时别让请求干等超时,直接说明原因
      sendLyricProxyJson(res, 503, { error: `Cannot reach Google (Gemini): ${aiRoute.reason}. Turn on the proxy or TUN and try again.` });
      return;
    }
    const body = await readLimitedBody(req);
    const handlerModule = await import(pathToFileURL(path.join(__dirname, 'api', route.file)).href);
    const handler = handlerModule.default as (...args: any[]) => Promise<any>;

    if (route.style === 'node') {
      // Vercel 风格 (req, res):补上 req.body 与 res.status().json()
      let parsed: unknown = {};
      try {
        parsed = body.length > 0 ? JSON.parse(body.toString('utf-8')) : {};
      } catch {
        sendLyricProxyJson(res, 400, { error: 'Invalid JSON body' });
        return;
      }
      const shimReq = Object.assign(req, { body: parsed });
      const shimRes = Object.assign(res, {
        status(code: number) {
          res.statusCode = code;
          return shimRes;
        },
        json(payload: unknown) {
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify(payload));
          return shimRes;
        },
      });
      await handler(shimReq, shimRes);
      return;
    }

    // Edge 风格 (Request) => Response
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      if (value) headers.set(key, Array.isArray(value) ? value.join(', ') : value);
    }
    const response: Response = await handler(new Request(`http://localhost${requestUrl.pathname}`, {
      method: 'POST',
      headers,
      body: new Uint8Array(body),
    }));
    res.statusCode = response.status;
    response.headers.forEach((value, key) => res.setHeader(key, value));
    res.end(Buffer.from(await response.arrayBuffer()));
  } catch (error) {
    console.error('Vite AI proxy request failed:', error instanceof Error ? error.message : error);
    if (!res.headersSent) sendLyricProxyJson(res, 500, { error: 'AI request failed' });
  }
};

function aiProxyPlugin(mode: string) {
  loadAiEnv(mode);
  return {
    name: 'folia-ai-proxy',
    apply: 'serve' as const,
    configureServer(server: ViteDevServer) {
      server.middlewares.use(aiProxyMiddleware);
    },
    configurePreviewServer(server: PreviewServer) {
      server.middlewares.use(aiProxyMiddleware);
    },
  };
}

// The watcher hands its ignore functions native paths, with either separator; path.relative
// compares them case-insensitively on Windows.
function isInClaudeFolder(file: string): boolean {
  const relative = path.relative(claudeFolder, path.resolve(__dirname, file));
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`);
}

export default async function viteConfig(_config: ConfigEnv): Promise<UserConfig> {
  let commitHash = '';
  if (process.env.VERCEL_GIT_COMMIT_SHA) {
    commitHash = process.env.VERCEL_GIT_COMMIT_SHA.substring(0, 7);
  } else {
    try {
      commitHash = execSync('git rev-parse --short HEAD').toString().trim();
    } catch (e) {
      console.warn('Could not get commit hash:', e);
      commitHash = 'unknown, probably dev version';
    }
  }

  let gitBranch = '';
  if (process.env.VERCEL_GIT_COMMIT_REF) {
    gitBranch = process.env.VERCEL_GIT_COMMIT_REF;
  } else {
    try {
      gitBranch = execSync('git rev-parse --abbrev-ref HEAD').toString().trim();
    } catch (e) {
      console.warn('Could not get git branch:', e);
      gitBranch = 'unknown';
    }
  }

  let commitSuffix = '';
  const canResolveCommitName = /^[0-9a-f]{7,40}$/i.test(commitHash) && !/^0+$/.test(commitHash);
  if (canResolveCommitName) {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 2000);
      const res = await fetch(`https://namoe.izuna.top/api/namoe?hash=${commitHash}`, {
        signal: controller.signal
      });
      clearTimeout(timeout);

      if (res.ok) {
        const data = await res.json() as { name?: string };
        if (data?.name) {
          commitSuffix = `/${data.name}`;
        }
      }
    } catch (e) {
      // Ignore errors during fetch to prevent build failure
    }
  }
  if (process.env.REQUIRE_COMMIT_NAME === 'true' && canResolveCommitName && !commitSuffix) {
    throw new Error(`Could not resolve the commit name for ${commitHash}`);
  }

  // 请求 AMLL 官方 API 时 UA 里的构建身份，见 dev/build/buildIdentity.mjs
  const buildRepo = resolveBuildRepo(process.env, () => execSync('git remote get-url origin', { stdio: ['ignore', 'pipe', 'ignore'] }).toString());
  const buildCommit = normalizeBuildCommit(commitHash);
  // 官方 / 自部署 / 非官方：设置里的版本号、扫码诊断报告和反馈入口都会读它
  // 开发服务器可以用 FOLIA_DEV_BUILD_KIND 钉住（Playwright 用）；vite build 不认这个变量。
  const buildKind = resolveDevBuildKindOverride(_config.command, process.env) ?? resolveBuildKind(process.env, buildRepo);

  const appVersionLabel = process.env.APP_VERSION_LABEL?.trim() || 'Realeco';
  const appReleaseChannel = process.env.APP_RELEASE_CHANNEL?.trim().toLowerCase() || 'realeco';
  const dockerStackVersion = process.env.DOCKER_STACK_VERSION?.trim() || '';
  // The platforms the anonymous lyric fallback may stand in for (dev/build/lyricFallbackPlatforms.mjs).
  const lyricFallbackPlatforms = resolveLyricFallbackPlatforms(process.env);
  // Curated in CONTRIBUTORS.md; baked into this build so the Help page needs no GitHub request.
  const people = readContributors(path.resolve(__dirname, 'CONTRIBUTORS.md'));
  const avatars = _config.command === 'serve' || process.env.ELECTRON === 'true'
    ? await contributorAvatars(people, __dirname, _config.command === 'build')
    : null;

  // The /__folia_cover/ route (public/folia-cover-sw.js) runs inside the PWA worker instead of as a
  // worker of its own: a scope holds one registration, so a second script at '/' replaced sw.js and
  // left the precache with nothing to serve it offline. The query is the file's content hash: an edit
  // to it alone still changes sw.js, and the new copy is not taken from the HTTP cache (imported
  // scripts go through it under the default updateViaCache).
  const localCoverWorkerImport = `folia-cover-sw.js?v=${createHash('sha256')
    .update(fs.readFileSync(path.resolve(__dirname, 'public/folia-cover-sw.js')))
    .digest('hex')
    .slice(0, 12)}`;

  return {
    base: process.env.ELECTRON === 'true' ? './' : '/',
    worker: {
      format: 'es'
    },
    optimizeDeps: {
      // The app's own pages only. Left to its default (every **/*.html under the root) the startup
      // dep scan also crawls each git worktree under .claude/worktrees, a whole copy of the app apiece.
      entries: ['*.html'],
      // Only metadataParser.worker.ts imports music-metadata, and the startup dep scan does not
      // follow worker entries. Left out, the first local import discovers it at runtime, Vite
      // re-optimizes, and every open page is force-reloaded ("optimized dependencies changed").
      include: ['music-metadata'],
    },
    build: {
      rollupOptions: {
        input: {
          main: 'index.html',
          stageClient: 'stage-client.html',
          modExport: 'mod-export.html',
          // 壁纸模式的输入浮窗：透明小窗里只有那一个输入框（electron/wallpaper/textInputOverlay.cjs）。
          wallpaperInput: 'wallpaper-input.html',
        },
        output: {
          // Rolldown ignores manualChunks once codeSplitting is set, so every manual split lives here.
          codeSplitting: {
            groups: [
              // three.js is a large dependency used only by the diorama 3D visualizer. Split it into its
              // own chunk so it doesn't bloat the main bundle past the PWA precache size limit (each file
              // must stay under workbox.maximumFileSizeToCacheInBytes to be cached for offline use).
              { name: 'three', test: /[\\/]node_modules[\\/]three[\\/]/ },
              // lucide's dynamicIconImports (folium.ui.icon, theme lyricsIcons) makes every icon a dynamic
              // entry, so rolldown gives each icon a chunk of its own - the ones the app imports by name
              // too, which turns them into ~200 single-file startup requests the precache leaves out.
              // An icon referenced by more than its own loader is one the app imports: keep those in
              // one ordinary chunk.
              {
                name: 'lucide-icons',
                test: /[\\/]node_modules[\\/]lucide-react[\\/]dist[\\/]esm[\\/]icons[\\/]/,
                minShareCount: 2,
              },
            ],
          },
          // Icons only reachable through dynamicIconImports stay one chunk each (~1600 of them), loaded
          // when a mod or a theme's lyricsIcons asks for that icon. They live in one directory so the
          // PWA precache can leave them out; workbox.runtimeCaching keeps the ones that get used.
          chunkFileNames(chunk) {
            return chunk.moduleIds.some(id => id.includes('/node_modules/lucide-react/dist/esm/icons/'))
              && chunk.moduleIds.length === 1
              ? 'assets/folium-icons/[name]-[hash].js'
              : 'assets/[name]-[hash].js';
          },
        },
      },
    },
    server: {
      port: 3000,
      host: '0.0.0.0',
      // Stage 中继(Host 页 WebSocket 与遥控 HTTP)走同源代理,反代只需暴露 3000 一个端口
      proxy: {
        '/stage': { target: `http://127.0.0.1:${process.env.STAGE_PORT || 4100}`, ws: true },
        // 网易云 API 经中继同源代理(中继会换成 Host 账号的 cookie),配合 VITE_NETEASE_API_BASE=/ncm
        '/ncm': { target: `http://127.0.0.1:${process.env.STAGE_PORT || 4100}` },
        // QQ 音乐 API 同样经中继代理(换成 Host 的 QQ 会话),配合 VITE_QQ_API_BASE=/qq
        '/qq': { target: `http://127.0.0.1:${process.env.STAGE_PORT || 4100}` },
        // 酷狗音乐 API 同样经中继代理(换成 Host 的酷狗会话),配合 VITE_KUGOU_API_BASE=/kugou
        '/kugou': { target: `http://127.0.0.1:${process.env.STAGE_PORT || 4100}` },
      },
      allowedHosts: true,
      watch: {
        // Build output and model weights are not sources, and watching them breaks packaging: the
        // watcher opens a handle on every directory it finds, and electron-builder packages by
        // extracting Electron into release/win-unpacked.tmp and renaming it to release/win-unpacked.
        // On Windows that rename fails with EPERM while anything holds the directory - so a dev
        // server left running in another terminal kills every `npm run build:electron`.
        // .claude holds the git worktrees of parallel sessions, each a full checkout of the repo:
        // watched, they cost one handle per file (hundreds of thousands on Windows), and setting
        // those up starves the dev server for minutes before it answers the first page.
        // Only the .claude folder next to this config is left out: a session's dev server runs from
        // its own worktree under <repo>/.claude/worktrees/, so a glob such as **/.claude/** matches
        // every file it serves and hot reload never fires. The other worktrees are not under its root.
        // dist-mods/ is the build output of the source mods (dev/sources/build.mjs --watch rewrites it); the app's
        // main process reloads it, the page never imports it.
        ignored: ['**/release/**', '**/models/**', '**/dist-mods/**', isInClaudeFolder],
      },
    },
    plugins: [
      avatars?.plugin,
      devLyricProxyPlugin(),
      previewLyricProxyPlugin(),
      aiProxyPlugin(_config.mode),
      commandPinyinPlugin(),
      traditionalLocalePlugin(),
      webSourcePlugin(),
      icuFoliaDataPlugin(),
      nebbiaStrokesPlugin(),
      // Only the fallback platforms this build carries are bundled (virtual:folia-lyric-fallback-platforms).
      lyricFallbackPlatformsPlugin({ platforms: lyricFallbackPlatforms }),
      // The desktop build leaves the fallback's list in dist/, for the installer's to be checked against.
      ...(process.env.ELECTRON === 'true' ? [lyricFallbackStampPlugin(lyricFallbackPlatforms)] : []),
      react(),
      VitePWA({
        registerType: 'autoUpdate',
        includeAssets: ['icon.svg'],
        devOptions: {
          enabled: true
        },
        workbox: {
          maximumFileSizeToCacheInBytes: 5000000,
          importScripts: [localCoverWorkerImport],
          // Docker serves this file dynamically; it must never be pinned in the PWA precache.
          // The cover route is stored with the worker script itself, so precaching it is redundant.
          globIgnores: ['**/runtime-config.js', '**/assets/folium-icons/**', '**/folia-cover-sw.js'],
          runtimeCaching: [{
            // Per-icon chunks load on demand. Their names are content-hashed, so an icon cached on
            // first use can be served as-is when the app later starts offline.
            urlPattern: /\/assets\/folium-icons\/[^/]+\.js$/,
            handler: 'CacheFirst',
            options: {
              cacheName: 'folia-lucide-icons',
              expiration: { maxEntries: 400 },
            },
          }, {
            // Tune's pixel font (~780 KB) is only fetched when that style is used, so it is cached then rather than
            // precached for everyone; content-hashed like the icons, so a cached copy serves offline as-is.
            urlPattern: /\/assets\/[^/]+\.fpx$/,
            handler: 'CacheFirst',
            options: {
              cacheName: 'folia-tune-font',
              expiration: { maxEntries: 4 },
            },
          }],
          // API navigations must reach the deployment platform instead of the SPA shell. Opening a
          // local cover in its own tab is a navigation too, and the cover route already answers it.
          navigateFallbackDenylist: [/^\/api(?:\/|$)/, /^\/__folia_cover\//]
        },
        manifest: {
          name: 'Folia Music',
          short_name: 'Folia',
          description: 'A beautiful AI-themed music player',
          theme_color: '#09090b',
          background_color: '#09090b',
          display: 'standalone',
          icons: [
            {
              src: 'icon.svg',
              sizes: '512x512',
              type: 'image/svg+xml',
              purpose: 'any maskable'
            }
          ]
        }
      })
    ],
    define: {
      '__COMMIT_HASH__': JSON.stringify(commitHash + commitSuffix),
      '__GIT_BRANCH__': JSON.stringify(gitBranch),
      '__BUILD_REPO__': JSON.stringify(buildRepo),
      '__BUILD_COMMIT__': JSON.stringify(buildCommit),
      '__BUILD_KIND__': JSON.stringify(buildKind.kind),
      '__BUILD_HOST__': JSON.stringify(buildKind.host ?? ''),
      '__APP_VERSION__': JSON.stringify(JSON.parse(fs.readFileSync(path.resolve(__dirname, 'package.json'), 'utf-8')).version),
      '__APP_VERSION_LABEL__': JSON.stringify(appVersionLabel),
      '__FORK_VERSION__': JSON.stringify(readForkVersion()),
      '__APP_RELEASE_CHANNEL__': JSON.stringify(appReleaseChannel),
      '__DOCKER_STACK_VERSION__': JSON.stringify(dockerStackVersion),
      '__LYRIC_FALLBACK_PLATFORMS__': JSON.stringify(lyricFallbackPlatforms),
      // Every platform the fallback knows, carried or not: only the ids, so the relay's table stays out of the page.
      '__LYRIC_FALLBACK_KNOWN_PLATFORMS__': JSON.stringify(LYRIC_FALLBACK_PLATFORMS),
      '__CONTRIBUTORS__': JSON.stringify(avatars?.contributors ?? people)
    },
    resolve: {
      alias: {
        '@': path.resolve(__dirname, './src'),
        // 音源模组共用的纯函数（packages/folium-source-kit），宿主和 sources/ 都从包的入口取。
        '@folia/folium-source-kit': path.resolve(__dirname, './packages/folium-source-kit/src/index.ts'),
        // 宿主的匿名歌词保底（packages/lyric-fallback），只有 src/services/lyricFallback/ 取（D133）。
        '@folia/lyric-fallback': path.resolve(__dirname, './packages/lyric-fallback/src/index.ts'),
      }
    }
  };
}

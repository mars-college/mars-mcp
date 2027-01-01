import { createApp } from './app.js';
import { loadAuthConfig, discordConfigured, servicePrincipalWarnings } from './auth-config.js';
import { DiscordArchive, discordArchiveEnvironment } from './discord-archive.js';
import { DiscordDigest, discordDigestEnvironment } from './discord-digest.js';
import { Lights, lightsEnvironment } from './lights.js';
import { ToolEmbeddings, toolEmbeddingEnvironment } from './tool-embeddings.js';

const host = process.env.BIND_HOST?.trim() || '127.0.0.1';
const portValue = process.env.PORT?.trim() || '4400';
if (!/^[1-9]\d*$/.test(portValue) || Number(portValue) > 65535) {
  throw new Error('PORT must be decimal digits in the range 1-65535');
}
const port = Number(portValue);
const config = loadAuthConfig(process.env.PUBLIC_URL?.trim() || `http://localhost:${port}`);
const archiveOptions = discordArchiveEnvironment(config.discordGuildId);
const discordArchive = archiveOptions ? new DiscordArchive(archiveOptions) : undefined;
const digestOptions = discordDigestEnvironment(process.env);
if (digestOptions && !discordArchive) throw new Error('Discord digest requires MARS_DISCORD_ARCHIVE_PATH');
const discordDigest = digestOptions && discordArchive ? new DiscordDigest(discordArchive, digestOptions) : undefined;
const embeddingOptions = toolEmbeddingEnvironment(process.env);
const { app, store, extensions, toolChanges } = createApp(config, {
  embeddings: embeddingOptions && new ToolEmbeddings(embeddingOptions),
  resourceCatalogPath: process.env.MARS_RESOURCE_CATALOG?.trim() || undefined,
  resourceRoot: process.env.MARS_RESOURCE_ROOT?.trim() || undefined,
  googleServiceAccountJson: process.env.MARS_GOOGLE_SERVICE_ACCOUNT_JSON?.trim() || undefined,
  driveFolder: process.env.MARS_DOCS_PUBLISH_FOLDER_ID?.trim() || undefined,
  calendarEnv: process.env,
  discordArchive,
  discordDigest,
  lights: (() => { const options = lightsEnvironment(process.env); return options ? new Lights(options) : undefined; })(),
  peopleNamesEnv: process.env,
  extensionsEnv: process.env,
  mountsEnv: process.env,
  filesPath: process.env.MARS_FILES_PATH?.trim() || undefined,
  cohortRole: process.env.MARS_FILES_ROLE?.trim() || undefined,
  filesExcludedServices: process.env.MARS_FILES_EXCLUDED_SERVICES?.split(',').map(name => name.trim()).filter(Boolean),
  avatarDir: process.env.MARS_AVATAR_DIR?.trim() || undefined,
});
for (const warning of servicePrincipalWarnings(config)) console.warn(`[mars-mcp] ${warning}`);
if (!discordConfigured(config)) console.warn('[mars-mcp] Discord authentication is not configured; new logins are disabled');
const server = app.listen(port, host, () => {
  discordArchive?.start();
  discordDigest?.start();
  extensions?.start();
  console.log(`[mars-mcp] listening on http://${host}:${port}`);
  console.log(`[mars-mcp] issuer ${config.issuer}`);
});
server.on('error', async () => {
  console.error('[mars-mcp] listen failed');
  await extensions?.close();
  await discordDigest?.close();
  await discordArchive?.close();
  store.close();
  process.exit(1);
});
let shuttingDown = false;
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[mars-mcp] ${signal} received, shutting down`);
    toolChanges?.close();
    const closingExtensions = extensions?.close();
    server.close(async () => {
      await closingExtensions;
      await discordDigest?.close();
      await discordArchive?.close();
      store.close();
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 5_000).unref();
  });
}

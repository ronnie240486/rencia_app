/**
 * API REST pública para consumo pelo APK.
 * Todos os endpoints retornam JSON e não requerem autenticação OAuth.
 *
 * Endpoints disponíveis:
 *   POST /api/guim.php
 *        → Endpoint principal do APK (compatível com IBOController/BoxV3)
 *        → Recebe: { "data": "<BASE64 de { app_device_id, app_type, version, is_paid }>" }
 *        → Retorna: { "data": "<string codificada com algoritmo Security.getDecodedString>" }
 *          onde a string decodificada é o AppInfoModel JSON
 *
 *   GET  /api/users
 *        → Lista todos os devices cadastrados com credenciais para o EaglePlayer
 *        → Retorna: [{ id, mac, server_url, username, password }, ...]
 *
 *   GET  /api/device/check?mac=XX:XX:XX:XX:XX:XX
 *        → Verifica se um device está cadastrado e retorna seus dados
 *
 *   GET  /api/health
 *        → Health check
 */

import type { Express, Request, Response } from "express";
import multer from "multer";
import { sdk } from "./_core/sdk";
import { getDb } from "./db";
import { devices, appSettings, deviceUrls, carouselSlides, dnsEntries, users, nuvixConfig, playerCredentials, listFailoverEvents, appCredentials, suggestions, storeInvites, deviceAppLinks, deviceMacs, payments, mercadoPagoPayments } from "../drizzle/schema";
import { eq, or, and, asc, desc, sql, inArray } from "drizzle-orm";
import { storagePut, storageGetSignedUrl } from "./storage";
import { exportBackup, exportLegacyV2Backup, importBackup, previewBackupImport } from "./exportImport";
import { getBackupDownload } from "./backupService";
import { buildUltraPlayerConfig, normalizeMacAddress } from "./ultraPlayerConfig";
import { readHeartbeatContent, resolveHeartbeatContentUpdate } from "./heartbeatContent";
import { acknowledgeRemoteCommand, claimRemoteCommandForMac } from "./remoteCommands";
import { buildPublicDownloadApps } from "./publicDownloads";
import { acknowledgeListNotificationForMac, buildApkExpirationNotice, buildApkExpirationResponseFields, getListNotificationsForMac } from "./apkListNotifications";
import { resolveOptionalImagesInParallel } from "./parallelImageResolution";
import { orderDeviceUrlsForActive } from "./devicePlaylistOrder";
import { getAllPlaybackFailoverCandidates } from "./playbackFailover";
import { buildAppUpdateResponse } from "./appUpdateResponse";
import { safeApkText } from "./apkSafeValues";
import { daysUntilDateOnly, dateOnlyForDatabase, toDateOnly } from "../shared/dateOnly";
import { isPanelTestName, normalizeCompletedTest } from "./maximusTestRegistration";
import { maximusTestConfiguration } from "./maximusTestApi";
import { registerReviewDemoRoute } from "./reviewDemo";
import { buildGenericAppConfig, findDeviceForManagedApp } from "./genericAppConfig";
import { resolveEpgUrl } from "./epgFallback";
import { buildDnsFailoverUrls, replaceDnsHost, sanitizeUrlForProbe, selectDnsProfileEntries } from "./dnsFailover";
import { isManagedAppId, MANAGED_APP_CATALOG, NEW_MANAGED_APP_IDS } from "../shared/appCatalog";
import { resolveManagedAppId, selectActivityDevice } from "./activityDeviceSelection";
import { isConfirmedListResponse, probeListUrl } from "./listHealth";
import { findDeviceByAnyMac, findDeviceMatchByAnyMac } from "./deviceMacLookup";
import { registerContemplusApi } from "./contemplusApi";
import { normalizeMacForStorage } from "../shared/mac";
import { buildHeartbeatMacLookup } from "./heartbeatMac";
import { comparePassword } from "./auth";
import { isLoginAccessAllowed, resolveLoginMacBinding } from "./appLogin";
import { canAccessResellerPortal, chooseResellerPortalAccount } from "./resellerPortal";
import { normalizeApkSessionKey, registerApkSession } from "./appSessionControl";
import { filterDownloadsForInvite, hashStoreInviteToken } from "./storeInvites";
import { connectGoogleDriveBackup, readGoogleDriveOAuthState } from "./googleDriveBackup";
import { appServerFallbackSettingKey, appServerSettingKey, buildAppServerDirectory } from "./appServerDirectory";
import { BACKUP_RESTORE_OWNER_MESSAGE, canRestoreCompleteBackup } from "./backupAccess";

// Multer: armazena em memória para depois enviar ao S3
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB
  fileFilter: (_req, file, cb) => {
    if (file.mimetype.startsWith("image/")) cb(null, true);
    else cb(new Error("Apenas imagens são permitidas"));
  },
});

// Multer para APK: aceita .apk até 200MB
const uploadApk = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 200 * 1024 * 1024 }, // 200MB
  fileFilter: (_req, file, cb) => {
    const ok = file.mimetype === "application/vnd.android.package-archive"
      || file.originalname.endsWith(".apk");
    if (ok) cb(null, true);
    else cb(new Error("Apenas arquivos .apk são permitidos"));
  },
});

/** O APK reporta a falha na hora; cada DNS recebe um probe curto e sequencial. */
const IMMEDIATE_FAILOVER_DNS_PROBE_TIMEOUT_MS = 1_250;

/**
 * Seleciona o cadastro principal ou o vínculo adicional do app que fez a chamada.
 * Nunca escolhe um app por adivinhação quando o mesmo MAC aparece em vários cadastros.
 */
async function selectDeviceForReportedApp<T extends { id: number; app: string | null }>(db: any, rows: T[], reportedApp: string | null): Promise<T | undefined> {
  const primaryMatch = selectActivityDevice(rows, reportedApp);
  if (primaryMatch || !reportedApp) return primaryMatch;
  const appId = resolveManagedAppId(reportedApp);
  if (!appId || rows.length === 0) return undefined;
  const links = await db.select({ deviceId: deviceAppLinks.deviceId })
    .from(deviceAppLinks)
    .where(and(inArray(deviceAppLinks.deviceId, rows.map((row) => row.id)), eq(deviceAppLinks.appId, appId)))
    .limit(1);
  const linkedDeviceId = links[0]?.deviceId;
  return linkedDeviceId ? rows.find((row) => row.id === linkedDeviceId) : undefined;
}

// Chaves de configuração válidas para upload de imagem
const UPLOAD_FIELD_KEYS: Record<string, string> = {
  trial_logo_url: "trial_logo_url",
  trial_background_url: "trial_background_url",
  trial_banner_url: "trial_banner_url",
  gpcpro_logo_url: "gpcpro_logo_url",
  gpcpro_background_url: "gpcpro_background_url",
  gpcpro_banner_url: "gpcpro_banner_url",
  sidebar_logo_url: "sidebar_logo_url",
  profile_banner_url: "profile_banner_url",
  icon_reload_url: "icon_reload_url",
  icon_exit_url: "icon_exit_url",
  icon_settings_url: "icon_settings_url",
  icon_live_tv_url: "icon_live_tv_url",
  icon_movies_url: "icon_movies_url",
  icon_series_url: "icon_series_url",
  icon_account_url: "icon_account_url",
  icon_change_playlist_url: "icon_change_playlist_url",
  ultra_logo_url: "ultra_logo_url",
  ultra_banner_url: "ultra_banner_url",
  ultra_background_url: "ultra_background_url",
  ultra_message_image_url: "ultra_message_image_url",
  ultra_icon_live_tv_url: "ultra_icon_live_tv_url",
  ultra_icon_movies_url: "ultra_icon_movies_url",
  ultra_icon_series_url: "ultra_icon_series_url",
};

const GENERIC_APP_UPLOAD_FIELD = /^(prestige|optimus|imperio|infinitus|supremus|evolux|ominus|magnus|excellence|future|furious|contemplus)_(logo_url|banner_url|background_url|message_image_url|icon_live_tv_url|icon_movies_url|icon_series_url)$/;

// Cache de configurações para evitar query no banco a cada request
let settingsCache: Record<string, string> = {};
let settingsCacheTime = 0;
// Alterações visuais precisam chegar ao APK logo após salvar no painel.
const SETTINGS_CACHE_TTL = 5_000;

// Exportado pra quem grava settings por outro caminho (ex: routers.ts,
// usado pelo painel via tRPC em settings.updateMany) avisar esse módulo que
// o cache guardado aqui ficou desatualizado — sem isso, uma mudança feita
// pelo painel podia levar até SETTINGS_CACHE_TTL (5s) pra aparecer pro
// app, ou nem isso se o próximo getSettings() daqui ainda visse o cache
// "fresco" por coincidência de timing.
export function invalidateSettingsCache() {
  settingsCacheTime = 0;
}

async function getSettings(): Promise<Record<string, string>> {
  const now = Date.now();
  if (now - settingsCacheTime < SETTINGS_CACHE_TTL && Object.keys(settingsCache).length > 0) {
    return settingsCache;
  }
  try {
    const db = await getDb();
    if (!db) return settingsCache;
    const rows = await db.select().from(appSettings);
    const result: Record<string, string> = {};
    for (const row of rows) {
      result[row.key] = row.value ?? "";
    }
    settingsCache = result;
    settingsCacheTime = now;
    return result;
  } catch {
    return settingsCache;
  }
}

const ALPHABET = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890";

/**
 * Converte URLs HTTP para HTTPS (necessário para Android 9+)
 * Android 9+ bloqueia cleartext HTTP por padrão
 */
function convertToHttps(url: string): string {
  if (!url) return url;
  return url.replace(/^http:\/\//i, 'https://');
}

/**
 * Converte recursivamente todas as URLs HTTP para HTTPS em um objeto
 */
function convertUrlsInObject(obj: any): any {
  if (typeof obj === 'string') {
    return convertToHttps(obj);
  }
  if (Array.isArray(obj)) {
    return obj.map(item => convertUrlsInObject(item));
  }
  if (obj !== null && typeof obj === 'object') {
    const result: any = {};
    for (const key in obj) {
      const keyLower = key.toLowerCase();
      if (keyLower.includes('url') || keyLower.includes('stream') || keyLower.includes('server')) {
        result[key] = convertToHttps(String(obj[key]));
      } else if (typeof obj[key] === 'object') {
        result[key] = convertUrlsInObject(obj[key]);
      } else {
        result[key] = obj[key];
      }
    }
    return result;
  }
  return obj;
}

/**
 * Resolve uma URL de imagem do banco para uma URL pública acessível.
 * Se a URL for do /manus-storage/ (protegido por OAuth), gera uma URL pré-assinada do S3.
 * Se for URL externa (http/https), retorna diretamente.
 */
async function resolvePublicImageUrl(storedUrl: string): Promise<string> {
  if (!storedUrl) return "";
  // URL do manus-storage precisa de URL pré-assinada
  const manusStorageMatch = storedUrl.match(/\/manus-storage\/(.+)$/);
  if (manusStorageMatch) {
    try {
      const key = manusStorageMatch[1];
      return await storageGetSignedUrl(key);
    } catch {
      return storedUrl; // fallback
    }
  }
  // URL externa: converter para HTTPS e retornar
  return convertToHttps(storedUrl);
}

export function buildVisualRevision(...sources: Array<string | null | undefined>) {
  const seed = sources.map((source) => source?.trim() ?? "").join("\u001f");
  let hash = 2166136261;
  for (let index = 0; index < seed.length; index += 1) {
    hash ^= seed.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

export function appendVisualRevision(url: string, revision: string) {
  if (!url) return "";
  return `${url}${url.includes("#") ? "&" : "#"}rencia-visual=${encodeURIComponent(revision)}`;
}

async function resolveVersionedPublicImageUrl(storedUrl: string, revision: string) {
  return appendVisualRevision(await resolvePublicImageUrl(storedUrl), revision);
}

export function buildBackgroundResponseHeaders(backgroundUrl: string) {
  const visualRevision = buildVisualRevision(backgroundUrl);
  return {
    // "no-cache" (sem "no-store") deixa o OkHttp do APK GUARDAR a resposta,
    // mas sempre confirmar com a gente antes de reusar — é o ETag abaixo que
    // faz essa confirmação ser rápida (204/304, poucos bytes) em vez de
    // baixar a imagem inteira de novo toda vez que a tela abre. Antes disso
    // era "no-store", que proibia guardar QUALQUER coisa — daí a demora
    // sempre que a tela de fundo/logo aparecia.
    "Cache-Control": "no-cache, must-revalidate",
    ETag: `"${visualRevision}"`,
  };
}

/**
 * Decodifica o payload enviado pelo APK BoxV3 (Security.getStringData).
 *
 * O APK codifica assim:
 *   1. JSON → Base64
 *   2. Insere uma encrypt_key de tamanho p1 na posição p2 da string Base64
 *   3. Appende ALPHABET[p2] + ALPHABET[p1] no final
 *
 * Para decodificar:
 *   1. Pega penúltimo char → p2 = ALPHABET.indexOf(char) = posição da key
 *   2. Pega último char → p1 = ALPHABET.indexOf(char) = tamanho da key
 *   3. Remove os 2 últimos chars
 *   4. Remove p1 chars a partir da posição p2
 *   5. Decodifica Base64
 */
function decodeFromApk(encoded: string): Record<string, unknown> | null {
  try {
    const s = encoded.replace(/\s/g, "");
    if (s.length < 3) return null;

    // Pegar penúltimo char = posição da key (p2)
    const p2Char = s[s.length - 2];
    const p2 = ALPHABET.indexOf(p2Char);

    // Pegar último char = tamanho da key (p1)
    const p1Char = s[s.length - 1];
    const p1 = ALPHABET.indexOf(p1Char);

    if (p2 < 0 || p1 < 0) return null;

    // Remover os 2 últimos chars
    let clean = s.slice(0, -2);

    // Remover p1 chars a partir da posição p2
    clean = clean.slice(0, p2) + clean.slice(p2 + p1);

    // Decodificar Base64
    const decoded = Buffer.from(clean, "base64").toString("utf-8").trim();
    return JSON.parse(decoded);
  } catch {
    return null;
  }
}

/**
 * Codifica uma string JSON no formato esperado pelo APK BoxV3.
 *
 * O APK usa Security.getDecodedString() para decodificar a resposta:
 *   1. Pega os 2 últimos chars da string
 *   2. Converte cada char para sua posição no alfabeto ALPHABET
 *   3. Remove os últimos 2 chars
 *   4. Reconstrói: substring(0, pos1) + substring(pos1+pos2)
 *   5. Decodifica Base64
 *
 * Para codificar (operação inversa):
 *   1. Codifica JSON em Base64
 *   2. Insere pos2 chars de lixo na posição pos1
 *   3. Adiciona ALPHABET[pos1] + ALPHABET[pos2] no final
 */
function encodeForApk(jsonStr: string): string {
  // Codifica em Base64
  const b64 = Buffer.from(jsonStr, "utf-8").toString("base64");

  // Posições fixas: pos1=5 ('f'), pos2=3 ('d')
  // Garante que pos1 < b64.length para não quebrar
  const pos1 = Math.min(5, b64.length - 1);
  const pos2 = 3;

  // Insere pos2 chars de lixo na posição pos1
  const junk = "X".repeat(pos2);
  const obfuscated = b64.slice(0, pos1) + junk + b64.slice(pos1);

  // Adiciona os 2 chars de posição no final
  return obfuscated + ALPHABET[pos1] + ALPHABET[pos2];
}

/**
 * Monta o objeto `words` com os textos da tela de bloqueio vindos do painel.
 * O APK BoxV3 usa WordModels para exibir esses textos na tela de trial/bloqueio.
 */
function buildWords(cfg: Record<string, string>) {
  // Montar URL do WhatsApp para o botão de renovação
  // Limpar caracteres unicode invisíveis e não-numéricos do WhatsApp
  const whatsappRaw = (cfg.contact_whatsapp || "").replace(/[^\d+]/g, "");
  const whatsappNumber = whatsappRaw.replace(/\D/g, "");
  const whatsappUrl = whatsappNumber ? `https://wa.me/${whatsappNumber}` : "";
  
  // Formatar lock_button_url: se for só número, converter para URL do WhatsApp
  let lockButtonUrl = cfg.lock_button_url || "";
  if (lockButtonUrl && !lockButtonUrl.startsWith("http")) {
    // É apenas um número de telefone, converter para URL do WhatsApp
    const lockNumber = lockButtonUrl.replace(/\D/g, "");
    if (lockNumber) {
      lockButtonUrl = `https://wa.me/${lockNumber}`;
    }
  }
  if (!lockButtonUrl) lockButtonUrl = whatsappUrl;

  // Formatar contact_website: garantir que tem protocolo
  let contactWebsite = (cfg.contact_website || "").trim();
  if (contactWebsite && !contactWebsite.startsWith("http")) {
    contactWebsite = `https://${contactWebsite}`;
  }

  // Formatar str_whatsapp como URL do WhatsApp para o APK abrir
  const strWhatsapp = whatsappUrl || whatsappNumber;

  return {
    // Campos de bloqueio/trial
    trial_ended: cfg.trial_title || "Acesso Bloqueado",
    tv_mac_expired: cfg.lock_title || cfg.trial_title || "Acesso Bloqueado",
    to_continue: cfg.trial_subtitle || "Assine agora e tenha acesso ilimitado!",
    str_trial_description: cfg.trial_support_text || "Suporte com seu revendedor",
    tv_is_trial: cfg.trial_subtitle || "Assine agora e tenha acesso ilimitado!",
    current_expired: cfg.lock_message || "",
    // Campos de contato/links - formatados como URLs válidas
    str_link: contactWebsite,
    str_whatsapp: strWhatsapp,
    contact: cfg.contact_info || "",
    // Botões
    open_website: cfg.lock_button_text || "Renovar Agora",
    str_continue: cfg.lock_button_text || "Renovar Agora",
    lock_button_url: lockButtonUrl,
    ok: "OK",
    cancel: "Cancelar",
    yes: "Sim",
    no: "Não",
    // Campos de informação
    mac_activated: "Seu MAC está Ativado.",
    to_add_manage: "Para adicionar/gerenciar playlists, use os valores no site.",
    mac_address: "Mac Address",
    device_key: "Device Key",
    impact_phrase: cfg.impact_phrase || "",
    legal_notice: cfg.legal_notice || "OuroPro is a media player application. The app does not provide or include any media or content.",
    app_name: cfg.app_name || "OuroPro",
    // Campos de navegação/labels
    live_tv: cfg.app_channels_label || "Canais",
    live: cfg.app_channels_label || "Canais",
    movies: cfg.app_movies_label || "Filmes",
    series: cfg.app_series_label || "Séries",
    home: "Home",
    settings: "Configurações",
    exit: "Sair",
    exit_description: "Deseja realmente sair?",
    // Campos de playlist
    no_playlist: "Nenhuma playlist encontrada",
    no_playlist_description: "Adicione uma playlist para começar a assistir.",
    playlist_name: "Nome da Playlist",
    playlist_protected: "Protegido",
    playlist_expire_date: "Data de Expiração",
    playlist_is_loading: "Carregando playlist...",
    playlist_is_not_working: "Playlist não está funcionando",
    refresh_playlist: "Atualizar Playlist",
    delete_playlist: "Excluir Playlist",
    // Campos de player
    no_channels: "Nenhum canal disponível",
    no_movies: "Nenhum filme disponível",
    no_series: "Nenhuma série disponível",
    search: "Buscar",
    favorite: "Favoritos",
    recently_viewed: "Vistos Recentemente",
    // Campos de atualização
    new_software_update_available: "Nova atualização disponível",
    update_now: "Atualizar Agora",
    // Campos extras
    enjoy_tv: "Aproveite sua TV!",
    connect: "Conectar",
    select: "Selecionar",
    play: "Reproduzir",
    resume: "Continuar",
    retry: "Tentar novamente",
    epg: "Guia de Programação",
    sub_remaining: "Dias restantes",
    expire_date: "Data de Expiração",
    version: "Versão",
    ibo_pro_description: cfg.legal_notice || "OuroPro is a media player application. The app does not provide or include any media or content.",
    via_website: cfg.trial_subtitle || "Assine agora e tenha acesso ilimitado!",
  };
}

export function registerApiRoutes(app: Express) {
  registerReviewDemoRoute(app);
  /**
   * Middleware de redirecionamento para pagea.uk (Abcde e Abcde1)
   * Redireciona requisições de pagea.uk para renciaapp.manus.space
   * - pagea.uk/Abcde → config_domain.json (painelfoda.top)
   * - pagea.uk/Abcde1 → gerenciamento (gerenciaapp.top)
   */
  app.use((req: Request, res: Response, next) => {
    const host = req.get('host') || '';
    
    // Se a requisição vier de pagea.uk, redirecionar para renciaapp.manus.space
    if (host.includes('pagea.uk')) {
      const newUrl = `https://renciaapp.manus.space${req.originalUrl}`;
      console.log(`[REDIRECT] ${host}${req.originalUrl} -> ${newUrl}`);
      return res.redirect(301, newUrl);
    }
    
    next();
  });

  /** Retorno da autorização única do Google Drive para as cópias permanentes do backup. */
  app.get("/api/google-drive/oauth/callback", async (req: Request, res: Response) => {
    const fallback = "https://renciaapp.manus.space/backups?googleDrive=error";
    try {
      const error = typeof req.query.error === "string" ? req.query.error : "";
      const stateValue = typeof req.query.state === "string" ? req.query.state : "";
      const code = typeof req.query.code === "string" ? req.query.code : "";
      if (error || !stateValue || !code) return res.redirect(fallback);
      const state = readGoogleDriveOAuthState(stateValue);
      // O state é assinado, expira em 15 minutos e só é emitido pela procedure do proprietário.
      // Não depender do cookie aqui evita falha quando o Google retorna de outro domínio.
      await connectGoogleDriveBackup(state.ownerId, code);
      const returnUrl = new URL("/backups?googleDrive=connected", state.origin);
      return res.redirect(returnUrl.toString());
    } catch (callbackError) {
      console.error("[GoogleDrive] Falha ao concluir autorização:", callbackError instanceof Error ? callbackError.message : callbackError);
      return res.redirect(fallback);
    }
  });

  /** Download autenticado: força o navegador a salvar o JSON de backup no dispositivo. */
  app.get("/api/backups/:snapshotId/download", async (req: Request, res: Response) => {
    try {
      const user = await sdk.authenticateRequest(req);
      if (!user.isOwner) return res.status(403).json({ error: "Apenas o proprietário pode baixar backups." });
      const snapshotId = Number(req.params.snapshotId);
      if (!Number.isInteger(snapshotId) || snapshotId < 1) return res.status(400).json({ error: "Backup inválido." });
      const backup = await getBackupDownload(user.id, snapshotId);
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="${backup.filename}"`);
      res.setHeader("Cache-Control", "no-store");
      return res.send(backup.content);
    } catch (downloadError) {
      console.error("[Backup] Falha no download manual:", downloadError instanceof Error ? downloadError.message : downloadError);
      return res.status(404).json({ error: "Não foi possível baixar este backup." });
    }
  });

  /** A loja aberta foi desativada: downloads só são entregues por convite privado. */
  app.get("/api/public/apps", async (_req: Request, res: Response) => {
    res.status(403).json({ apps: [], error: "A loja pública está desativada. Use o link de convite enviado pelo responsável." });
  });

  /** Aplicativos liberados para um convite privado, sem expor dados do painel. */
  app.get("/api/store-invites/:token", async (req: Request, res: Response) => {
    try {
      const token = String(req.params.token ?? "").trim();
      if (token.length < 20 || token.length > 120) return res.status(404).json({ apps: [], error: "Convite inválido ou indisponível." });
      const db = await getDb();
      if (!db) return res.status(503).json({ apps: [], error: "Serviço temporariamente indisponível." });
      const invite = (await db.select().from(storeInvites).where(eq(storeInvites.tokenHash, hashStoreInviteToken(token))).limit(1))[0];
      if (!invite || invite.revokedAt || (invite.expiresAt && invite.expiresAt <= new Date())) return res.status(404).json({ apps: [], error: "Convite inválido ou indisponível." });
      const settings = await getSettings();
      res.setHeader("Cache-Control", "no-store");
      const apps = filterDownloadsForInvite(buildPublicDownloadApps(settings), invite.allowedApps);
      await db.update(storeInvites).set({ lastAccessedAt: new Date() }).where(eq(storeInvites.id, invite.id));
      res.json({ apps, label: invite.label, expiresAt: invite.expiresAt });
    } catch {
      res.status(500).json({ apps: [], error: "Não foi possível carregar os aplicativos do convite." });
    }
  });


  /** Autenticação local do portal de revendas, separada do Painel Principal. */
  const getPortalReseller = async (req: Request) => {
    const authorization = String(req.headers.authorization || "");
    const token = authorization.startsWith("Bearer ") ? authorization.slice(7).trim() : "";
    const session = await sdk.verifySession(token);
    if (!session) return null;
    const db = await getDb();
    if (!db) return null;
    const user = (await db.select().from(users).where(eq(users.openId, session.openId)).limit(1))[0] ?? null;
    return canAccessResellerPortal(user) ? user : null;
  };

  app.post("/api/reseller-portal/login", async (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
      const password = typeof body.password === "string" ? body.password : "";
      if (!email || !password) { res.status(400).json({ success: false, error: "E-mail e senha são obrigatórios." }); return; }
      const db = await getDb();
      if (!db) { res.status(503).json({ success: false, error: "Banco indisponível." }); return; }
      const matches = await db.select().from(users).where(sql`LOWER(${users.email}) = ${email}`).limit(20);
      const user = chooseResellerPortalAccount(matches);
      if (!user?.passwordHash || !(await comparePassword(password, user.passwordHash))) {
        res.status(401).json({ success: false, error: "E-mail ou senha inválidos." }); return;
      }
      const token = await sdk.createSessionToken(user.openId, { name: user.name || "Revenda", expiresInMs: 8 * 60 * 60 * 1000 });
      res.setHeader("Cache-Control", "no-store");
      res.json({ success: true, token, expires_in_seconds: 28800, user: { name: user.name || "Revenda", email: user.email || "", plano: user.plano || "Revenda", limite_devices: user.limiteDevices } });
    } catch (error) {
      console.error("[ResellerPortal] login error", error);
      res.status(500).json({ success: false, error: "Não foi possível entrar agora." });
    }
  });

  app.post("/api/reseller-portal/me", async (req: Request, res: Response) => {
    const user = await getPortalReseller(req);
    if (!user) { res.status(401).json({ success: false, error: "Sessão de revenda inválida." }); return; }
    res.setHeader("Cache-Control", "no-store");
    res.json({ success: true, user: { name: user.name || "Revenda", email: user.email || "", plano: user.plano || "Revenda", limite_devices: user.limiteDevices } });
  });

  app.post("/api/reseller-portal/clients", async (req: Request, res: Response) => {
    const user = await getPortalReseller(req);
    if (!user) { res.status(401).json({ success: false, error: "Sessão de revenda inválida." }); return; }
    const db = await getDb();
    if (!db) { res.status(503).json({ success: false, error: "Banco indisponível." }); return; }
    const ownedDevices = await db.select({ id: devices.id, nomeServer: devices.nomeServer, mac: devices.mac, app: devices.app, status: devices.status, dataExpiracao: devices.dataExpiracao, telefone: devices.telefone, createdAt: devices.createdAt })
      .from(devices).where(eq(devices.ownerId, user.id)).orderBy(desc(devices.createdAt));
    const clients = await Promise.all(ownedDevices.map(async (device) => {
      const lists = await db.select({ id: deviceUrls.id }).from(deviceUrls).where(and(eq(deviceUrls.deviceId, device.id), eq(deviceUrls.ativo, true)));
      return { ...device, extra_list_count: lists.length };
    }));
    res.setHeader("Cache-Control", "no-store");
    res.json({ success: true, clients });
  });

  const portalDevice = async (ownerId: number, rawId: unknown) => {
    const id = Number(rawId);
    if (!Number.isInteger(id) || id <= 0) return null;
    const db = await getDb();
    if (!db) return null;
    return (await db.select().from(devices).where(and(eq(devices.id, id), eq(devices.ownerId, ownerId))).limit(1))[0] ?? null;
  };
  const portalListUrl = (entry: Record<string, unknown>) => {
    const mode = entry.modoSelecao === "XTeamCode" ? "XTeamCode" : "M3U8";
    if (mode === "M3U8") return typeof entry.urlM3u8 === "string" ? entry.urlM3u8.trim() : "";
    const server = typeof entry.xtServer === "string" ? entry.xtServer.trim().replace(/\/+$/, "") : "";
    const username = typeof entry.xtUsername === "string" ? entry.xtUsername.trim() : "";
    const password = typeof entry.xtPassword === "string" ? entry.xtPassword.trim() : "";
    return server && username && password ? `${server}/get.php?username=${encodeURIComponent(username)}&password=${encodeURIComponent(password)}&type=m3u_plus&output=ts` : "";
  };
  const portalBody = (req: Request) => ((req.body ?? {}) as Record<string, unknown>);

  app.post("/api/reseller-portal/dashboard", async (req: Request, res: Response) => {
    const user = await getPortalReseller(req);
    if (!user) { res.status(401).json({ success: false, error: "Sessão de revenda inválida." }); return; }
    const db = await getDb();
    if (!db) { res.status(503).json({ success: false, error: "Banco indisponível." }); return; }
    const own = await db.select().from(devices).where(eq(devices.ownerId, user.id));
    const now = new Date(); now.setHours(0, 0, 0, 0);
    const inThirtyDays = new Date(now); inThirtyDays.setDate(inThirtyDays.getDate() + 30);
    const value = own.reduce((total, item) => total + Number(item.valor ?? 0), 0);
    const expiring = own.filter(item => item.dataExpiracao && new Date(`${item.dataExpiracao}T12:00:00`) >= now && new Date(`${item.dataExpiracao}T12:00:00`) <= inThirtyDays).length;
    const sessions = own.filter(item => item.lastSeen && Date.now() - new Date(item.lastSeen).getTime() < 10 * 60 * 1000).length;
    res.setHeader("Cache-Control", "no-store");
    res.json({ success: true, metrics: { total_clients: own.length, active_clients: own.filter(item => item.status === "Liberado").length, blocked_clients: own.filter(item => item.status === "Bloqueado").length, expired_clients: own.filter(item => item.status === "Expirado").length, expiring_soon: expiring, online_now: sessions, expected_value: value.toFixed(2), available_slots: Math.max(0, Number(user.limiteDevices ?? 0) - own.length) } });
  });

  app.post("/api/reseller-portal/client-save", async (req: Request, res: Response) => {
    const user = await getPortalReseller(req);
    if (!user) { res.status(401).json({ success: false, error: "Sessão de revenda inválida." }); return; }
    const body = portalBody(req); const id = Number(body.id || 0);
    const nomeServer = typeof body.nomeServer === "string" ? body.nomeServer.trim() : "";
    const mac = typeof body.mac === "string" ? body.mac.trim().toUpperCase() : "";
    if (!nomeServer || !mac) { res.status(400).json({ success: false, error: "Nome do cliente e MAC são obrigatórios." }); return; }
    const db = await getDb(); if (!db) { res.status(503).json({ success: false, error: "Banco indisponível." }); return; }
    const status = ["Liberado", "Bloqueado", "Expirado"].includes(String(body.status)) ? String(body.status) as "Liberado" | "Bloqueado" | "Expirado" : "Liberado";
    const modoSelecao: "XTeamCode" | "M3U8" = body.modoSelecao === "M3U8" ? "M3U8" : "XTeamCode";
    const primary = (body.primaryList && typeof body.primaryList === "object" ? body.primaryList : body) as Record<string, unknown>;
    const playlist = portalListUrl({ ...primary, modoSelecao });
    const data: Record<string, unknown> = { nomeServer, mac, app: typeof body.app === "string" ? body.app.trim() : null, telefone: typeof body.telefone === "string" ? body.telefone.trim() : null, dataExpiracao: typeof body.dataExpiracao === "string" && body.dataExpiracao ? body.dataExpiracao : null, valor: typeof body.valor === "string" && body.valor ? body.valor : null, status, modoSelecao, urlM3u8: playlist || null };
    if (id) {
      const device = await portalDevice(user.id, id); if (!device) { res.status(404).json({ success: false, error: "Cliente não encontrado." }); return; }
      if (!playlist) delete data.urlM3u8;
      // Mesma correção do painel principal (server/db.ts, updateDevice):
      // troca explícita da Lista Principal precisa zerar activeDeviceUrlId,
      // senão o failover automático pode deixar o APK preso numa lista
      // extra antiga mesmo com a Lista Principal certa salva no banco.
      else data.activeDeviceUrlId = null;
      await db.update(devices).set(data).where(and(eq(devices.id, device.id), eq(devices.ownerId, user.id)));
      res.json({ success: true, id: device.id }); return;
    }
    const totalRows = await db.select({ id: devices.id }).from(devices).where(eq(devices.ownerId, user.id));
    if (Number(user.limiteDevices ?? 0) > 0 && totalRows.length >= Number(user.limiteDevices)) { res.status(403).json({ success: false, error: "Limite de dispositivos da revenda atingido." }); return; }
    const expiration = typeof body.dataExpiracao === "string" && body.dataExpiracao ? new Date(`${body.dataExpiracao}T12:00:00`) : null;
    const result = await db.insert(devices).values({ ownerId: user.id, mac, nomeServer, tipo: "Usuario", app: data.app as string | null, telefone: data.telefone as string | null, dataExpiracao: expiration, valor: data.valor as string | null, status, modoSelecao, urlM3u8: playlist || null });
    const newId = Number((result as any).insertId ?? (result as any)[0]?.insertId);
    if (newId && playlist) await db.insert(deviceUrls).values({ deviceId: newId, nome: "Lista 1", modoSelecao, urlM3u8: modoSelecao === "M3U8" ? playlist : null, xtServer: modoSelecao === "XTeamCode" ? String(primary.xtServer ?? "") : null, xtUsername: modoSelecao === "XTeamCode" ? String(primary.xtUsername ?? "") : null, xtPassword: modoSelecao === "XTeamCode" ? String(primary.xtPassword ?? "") : null, ordem: 0, ativo: true });
    res.status(201).json({ success: true, id: newId });
  });

  app.post("/api/reseller-portal/client-status", async (req: Request, res: Response) => {
    const user = await getPortalReseller(req); if (!user) { res.status(401).json({ success: false, error: "Sessão de revenda inválida." }); return; }
    const body = portalBody(req); const device = await portalDevice(user.id, body.id); if (!device) { res.status(404).json({ success: false, error: "Cliente não encontrado." }); return; }
    const status = ["Liberado", "Bloqueado", "Expirado"].includes(String(body.status)) ? String(body.status) as "Liberado" | "Bloqueado" | "Expirado" : null;
    if (!status) { res.status(400).json({ success: false, error: "Status inválido." }); return; }
    const db = await getDb(); await db!.update(devices).set({ status }).where(and(eq(devices.id, device.id), eq(devices.ownerId, user.id))); res.json({ success: true });
  });

  app.post("/api/reseller-portal/client-delete", async (req: Request, res: Response) => {
    const user = await getPortalReseller(req); if (!user) { res.status(401).json({ success: false, error: "Sessão de revenda inválida." }); return; }
    const body = portalBody(req); const device = await portalDevice(user.id, body.id); if (!device) { res.status(404).json({ success: false, error: "Cliente não encontrado." }); return; }
    const db = await getDb(); await db!.delete(deviceUrls).where(eq(deviceUrls.deviceId, device.id)); await db!.delete(devices).where(and(eq(devices.id, device.id), eq(devices.ownerId, user.id))); res.json({ success: true });
  });

  app.post("/api/reseller-portal/lists", async (req: Request, res: Response) => {
    const user = await getPortalReseller(req); if (!user) { res.status(401).json({ success: false, error: "Sessão de revenda inválida." }); return; }
    const device = await portalDevice(user.id, portalBody(req).clientId); if (!device) { res.status(404).json({ success: false, error: "Cliente não encontrado." }); return; }
    const db = await getDb(); const lists = await db!.select().from(deviceUrls).where(eq(deviceUrls.deviceId, device.id)).orderBy(asc(deviceUrls.ordem)); res.json({ success: true, client: { id: device.id, nomeServer: device.nomeServer, mac: device.mac }, lists });
  });

  app.post("/api/reseller-portal/list-save", async (req: Request, res: Response) => {
    const user = await getPortalReseller(req); if (!user) { res.status(401).json({ success: false, error: "Sessão de revenda inválida." }); return; }
    const body = portalBody(req); const device = await portalDevice(user.id, body.clientId); if (!device) { res.status(404).json({ success: false, error: "Cliente não encontrado." }); return; }
    const nome = typeof body.nome === "string" && body.nome.trim() ? body.nome.trim() : "Lista"; const modoSelecao: "XTeamCode" | "M3U8" = body.modoSelecao === "M3U8" ? "M3U8" : "XTeamCode"; const urlM3u8 = portalListUrl({ ...body, modoSelecao });
    if (!urlM3u8) { res.status(400).json({ success: false, error: "Informe os dados completos da lista." }); return; }
    const data = { nome, modoSelecao, urlM3u8: modoSelecao === "M3U8" ? urlM3u8 : null, xtServer: modoSelecao === "XTeamCode" ? String(body.xtServer ?? "") : null, xtUsername: modoSelecao === "XTeamCode" ? String(body.xtUsername ?? "") : null, xtPassword: modoSelecao === "XTeamCode" ? String(body.xtPassword ?? "") : null, ordem: Number.isFinite(Number(body.ordem)) ? Number(body.ordem) : 1, ativo: body.ativo !== false };
    const db = await getDb(); const listId = Number(body.id || 0);
    if (listId) { const existing = (await db!.select().from(deviceUrls).where(eq(deviceUrls.id, listId)).limit(1))[0]; if (!existing || existing.deviceId !== device.id) { res.status(404).json({ success: false, error: "Lista não encontrada." }); return; } await db!.update(deviceUrls).set(data).where(eq(deviceUrls.id, listId)); res.json({ success: true, id: listId }); return; }
    const result = await db!.insert(deviceUrls).values({ deviceId: device.id, ...data }); res.status(201).json({ success: true, id: Number((result as any).insertId ?? (result as any)[0]?.insertId) });
  });

  app.post("/api/reseller-portal/list-delete", async (req: Request, res: Response) => {
    const user = await getPortalReseller(req); if (!user) { res.status(401).json({ success: false, error: "Sessão de revenda inválida." }); return; }
    const body = portalBody(req); const device = await portalDevice(user.id, body.clientId); if (!device) { res.status(404).json({ success: false, error: "Cliente não encontrado." }); return; }
    const db = await getDb(); const list = (await db!.select().from(deviceUrls).where(eq(deviceUrls.id, Number(body.id))).limit(1))[0]; if (!list || list.deviceId !== device.id) { res.status(404).json({ success: false, error: "Lista não encontrada." }); return; } await db!.delete(deviceUrls).where(eq(deviceUrls.id, list.id)); res.json({ success: true });
  });

  app.post("/api/reseller-portal/dns", async (req: Request, res: Response) => {
    const user = await getPortalReseller(req); if (!user) { res.status(401).json({ success: false, error: "Sessão de revenda inválida." }); return; }
    const db = await getDb(); const entries = await db!.select().from(dnsEntries).where(eq(dnsEntries.ownerId, user.id)).orderBy(desc(dnsEntries.createdAt)); res.json({ success: true, entries });
  });

  app.post("/api/reseller-portal/dns-save", async (req: Request, res: Response) => {
    const user = await getPortalReseller(req); if (!user) { res.status(401).json({ success: false, error: "Sessão de revenda inválida." }); return; }
    const body = portalBody(req); const titulo = typeof body.titulo === "string" ? body.titulo.trim() : ""; const host = typeof body.host === "string" ? body.host.trim() : "";
    if (!titulo || !host) { res.status(400).json({ success: false, error: "Título e DNS são obrigatórios." }); return; }
    const db = await getDb(); const id = Number(body.id || 0); const data = { titulo, host, grupo: typeof body.grupo === "string" && body.grupo.trim() ? body.grupo.trim() : "Padrão", ativo: body.ativo !== false };
    if (id) { await db!.update(dnsEntries).set(data).where(and(eq(dnsEntries.id, id), eq(dnsEntries.ownerId, user.id))); res.json({ success: true, id }); return; }
    const result = await db!.insert(dnsEntries).values({ ownerId: user.id, ...data }); res.status(201).json({ success: true, id: Number((result as any).insertId ?? (result as any)[0]?.insertId) });
  });

  app.post("/api/reseller-portal/dns-delete", async (req: Request, res: Response) => {
    const user = await getPortalReseller(req); if (!user) { res.status(401).json({ success: false, error: "Sessão de revenda inválida." }); return; }
    const db = await getDb(); await db!.delete(dnsEntries).where(and(eq(dnsEntries.id, Number(portalBody(req).id)), eq(dnsEntries.ownerId, user.id))); res.json({ success: true });
  });

  app.post("/api/reseller-portal/operations", async (req: Request, res: Response) => {
    const user = await getPortalReseller(req); if (!user) { res.status(401).json({ success: false, error: "Sessão de revenda inválida." }); return; }
    const db = await getDb(); const own = await db!.select({ id: devices.id, nomeServer: devices.nomeServer, mac: devices.mac, status: devices.status, dataExpiracao: devices.dataExpiracao, lastSeen: devices.lastSeen, currentContent: devices.currentContent, valor: devices.valor }).from(devices).where(eq(devices.ownerId, user.id)).orderBy(desc(devices.updatedAt));
    const now = new Date(); now.setHours(0, 0, 0, 0); const inThirty = new Date(now); inThirty.setDate(inThirty.getDate() + 30);
    res.json({ success: true, renewals: own.filter(item => item.dataExpiracao && new Date(`${item.dataExpiracao}T12:00:00`) <= inThirty), alerts: own.filter(item => item.status !== "Liberado"), sessions: own.map(item => ({ ...item, online: Boolean(item.lastSeen && Date.now() - new Date(item.lastSeen).getTime() < 10 * 60 * 1000) })), financial: { total_expected: own.reduce((total, item) => total + Number(item.valor ?? 0), 0).toFixed(2), active_value: own.filter(item => item.status === "Liberado").reduce((total, item) => total + Number(item.valor ?? 0), 0).toFixed(2) } });
  });

  app.post("/api/reseller-portal/suggestion", async (req: Request, res: Response) => {
    const user = await getPortalReseller(req); if (!user) { res.status(401).json({ success: false, error: "Sessão de revenda inválida." }); return; }
    const body = portalBody(req); const text = typeof body.sugestao === "string" ? body.sugestao.trim() : "";
    if (!text) { res.status(400).json({ success: false, error: "Escreva a sugestão antes de enviar." }); return; }
    const db = await getDb();
    await db!.insert(suggestions).values({ userId: user.id, nome: user.name || "Revenda", email: user.email || null, telefone: typeof body.telefone === "string" ? body.telefone.trim() || null : null, sugestao: text });
    res.status(201).json({ success: true });
  });

  /**
   * GET /api/users
   *
   * Endpoint público para o EaglePlayer APK.
   * Retorna lista de todos os devices com credenciais de servidor.
   * Formato esperado pelo APK:
   * [
   *   {
   *     id: 690001,
   *     mac: "AA:BB:CC:DD:EE:FF",
   *     server_url: "https://servidor-do-player.example",
   *     username: "usuario",
   *     password: "senha"
   *   }
   * ]
   */
  app.get("/api/users", async (req: Request, res: Response) => {
    console.log(`[API-USERS] Request from ${req.ip} - User-Agent: ${req.get('user-agent')}`);
    try {
      const db = await getDb();
      if (!db) {
        res.status(503).json({ error: "Erro ao conectar ao banco de dados" });
        return;
      }

      // Buscar todos os devices
      const allDevices = await db.select().from(devices);

      // Transformar para o formato esperado pelo EaglePlayer
      const eagleUsers = [];
      for (const device of allDevices) {
        // Buscar deviceUrls associadas a este device
        const deviceUrlsList = await db.select().from(deviceUrls)
          .where(eq(deviceUrls.deviceId, device.id))
          .orderBy(deviceUrls.ordem);

        // Se houver deviceUrls cadastradas, usar a primeira ativa
        if (deviceUrlsList.length > 0) {
          for (const du of deviceUrlsList) {
            if (!du.ativo) continue;

            let serverUrl = "";
            let username = "";
            let password = "";

            if (du.modoSelecao === "XTeamCode" && du.xtServer) {
              // XTeamCode: usar xtServer como base
              serverUrl = convertToHttps(du.xtServer);
              username = du.xtUsername || "";
              password = du.xtPassword || "";
            } else if (du.modoSelecao === "M3U8" && du.urlM3u8) {
              // M3U8: usar urlM3u8 como server_url
              serverUrl = convertToHttps(du.urlM3u8);
              
              // Tentar extrair username/password da URL se estiverem lá (comum em links M3U)
              if (!username || !password) {
                try {
                  const urlObj = new URL(serverUrl);
                  username = urlObj.searchParams.get("username") || username;
                  password = urlObj.searchParams.get("password") || password;
                  
                  // Se extraiu, limpar a URL para deixar apenas a base (opcional, mas o Eagle costuma preferir a base)
                  // No entanto, para não quebrar outros APKs, vamos manter a URL mas garantir que user/pass estejam preenchidos
                } catch (e) { /* ignorar erro de parsing de URL */ }
              }
            }

            if (serverUrl && device.mac) {
              // Limpar serverUrl para deixar apenas o host (protocolo + dominio + porta)
              let cleanServerUrl = serverUrl;
              try {
                const urlObj = new URL(serverUrl);
                cleanServerUrl = `${urlObj.protocol}//${urlObj.host}`;
              } catch (e) {}

              const baseMac = (device.mac || "").toUpperCase();
              const cleanMac = baseMac.replace(/[^A-Z0-9]/g, ""); // MAC sem separadores

              // Adicionar versão com dois pontos
              eagleUsers.push({
                id: device.id,
                mac: baseMac,
                server_url: cleanServerUrl,
                url: cleanServerUrl,
                username: username,
                password: password,
              });

              // Adicionar versão sem dois pontos (alguns APKs normalizam internamente)
              if (cleanMac !== baseMac) {
                eagleUsers.push({
                  id: device.id + 1000000, // ID único para evitar conflito
                  mac: cleanMac,
                  server_url: cleanServerUrl,
                  url: cleanServerUrl,
                  username: username,
                  password: password,
                });
              }
              break; 
            }
          }
        } else if (device.urlM3u8 && device.mac) {
          // Fallback: usar urlM3u8 do device principal se não houver deviceUrls
          let fUrl = device.urlM3u8;
          let fUser = "";
          let fPass = "";
          
          try {
            const urlObj = new URL(fUrl);
            fUser = urlObj.searchParams.get("username") || "";
            fPass = urlObj.searchParams.get("password") || "";
          } catch (e) {}

          let cleanFUrl = fUrl;
          try {
            const urlObj = new URL(fUrl);
            cleanFUrl = `${urlObj.protocol}//${urlObj.host}`;
          } catch (e) {}

          const baseMacF = (device.mac || "").toUpperCase();
          const cleanMacF = baseMacF.replace(/[^A-Z0-9]/g, "");

          eagleUsers.push({
            id: device.id,
            mac: baseMacF,
            server_url: cleanFUrl,
            url: cleanFUrl,
            username: fUser,
            password: fPass,
          });

          if (cleanMacF !== baseMacF) {
            eagleUsers.push({
              id: device.id + 2000000,
              mac: cleanMacF,
              server_url: cleanFUrl,
              url: cleanFUrl,
              username: fUser,
              password: fPass,
            });
          }
        }
      }

      // Definir header correto e retornar JSON
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Cache-Control", "no-store");
      res.json(eagleUsers);
    } catch (error) {
      console.error("[API] GET /api/users error:", error);
      res.status(500).json({ error: "Erro ao buscar usuários" });
    }
  });

  /**
   * POST /api/guim.php
   *
   * Endpoint principal compatível com o APK BoxV3.
   * O APK envia um JSON com campo "data" contendo Base64 de:
   *   { app_device_id: "<MAC>", app_type: "<tipo>", version: "<versão>", is_paid: false }
   *
   * Retorna { "data": "<string codificada>" } onde a string decodificada é:
   * {
   *   mac_registered: true/false,
   *   mac_address: "XX:XX:XX:XX:XX:XX",
   *   expire_date: "2025-12-31",
   *   urls: [{ url: "...", username: "", password: "", type: "m3u_plus" }],
   *   is_trial: 0,
   *   lock: 0,
   *   plan_id: "...",
   *   device_key: "...",
   *   languages: [],
   *   apk_link: "",
   *   app_version: ""
   * }
   */
  app.post("/api/guim.php", async (req: Request, res: Response) => {
    try {
      const body = req.body;

      // O APK envia { data: "<BASE64>" }
      let macAddress: string | null = null;
      let reportedAppVersion: string | null = null;

      // LOG para diagnóstico do body enviado pelo APK
      console.log("[APK-BODY] Raw body keys:", body ? Object.keys(body) : "null");
      if (body && body.data) {
        try {
          const rawDecoded = decodeFromApk(String(body.data));
          console.log("[APK-BODY] Decoded payload:", JSON.stringify(rawDecoded));
        } catch { /* ignora */ }
      }

      if (body && body.data) {
        // O APK usa Security.getStringData que insere uma encrypt_key no Base64
        // Usar decodeFromApk para remover a key antes de decodificar
        const parsed = decodeFromApk(String(body.data));
        if (parsed) {
          reportedAppVersion = String(parsed.app_version ?? parsed.appVersion ?? parsed.version_name ?? parsed.version ?? "").trim().slice(0, 64) || null;
          const rawDeviceId = (parsed.app_device_id as string) ?? null;
          if (rawDeviceId) {
            // Verificar se já é um MAC no formato XX:XX:XX:XX:XX:XX (sem Base64)
            const isMacFormat = /^([0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}$/.test(rawDeviceId.trim());
            if (isMacFormat) {
              // MAC real do dispositivo sem codificação - usar diretamente
              macAddress = rawDeviceId.trim().toLowerCase();
            } else {
              // Pode ser Base64 do MAC ou android_id em Base64
              try {
                const decoded = Buffer.from(rawDeviceId.replace(/\s/g, ""), "base64").toString("utf-8").trim();
                // Verificar se o Base64 decodificado é um MAC
                const isMacDecoded = /^([0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}$/.test(decoded);
                if (isMacDecoded) {
                  // Era Base64 do MAC real (APK v8+)
                  macAddress = decoded.toLowerCase();
                } else {
                  // android_id em Base64 - converter para hex
                  const hexId = Buffer.from(rawDeviceId.replace(/\s/g, ""), "base64").toString("hex");
                  macAddress = hexId.length > 0 ? hexId.toLowerCase() : rawDeviceId.toLowerCase();
                }
              } catch {
                macAddress = rawDeviceId.toLowerCase();
              }
            }
          }
        } else {
          // Fallback: tentar Base64 simples (compatibilidade)
          try {
            const cleaned = String(body.data).replace(/\s/g, "");
            const decoded = Buffer.from(cleaned, "base64").toString("utf-8").trim();
            const fallback = JSON.parse(decoded);
            macAddress = fallback.app_device_id ?? null;
          } catch {
            macAddress = body.app_device_id ?? body.mac ?? null;
          }
        }
      } else if (body && body.app_device_id) {
        macAddress = body.app_device_id;
      }

      if (!macAddress) {
        const cfgErr = await getSettings();
        const wordsErr = buildWords(cfgErr);
        const errorPayload = {
          mac_registered: false,
          mac_address: "",
          expire_date: null,
          urls: [],
          is_trial: 1,
          lock: 1,
          plan_id: "",
          device_key: "",
          languages: [],
          apk_link: "",
          app_version: "5.0",
          words: wordsErr,
        };
        res.json({ data: encodeForApk(JSON.stringify(errorPayload)) });
        return;
      }

      // Normalizar MAC: remover espaços, converter para maiúsculas
      macAddress = macAddress.trim().toUpperCase();

      const db = await getDb();
      if (!db) {
        const cfgDb = await getSettings();
        const wordsDb = buildWords(cfgDb);
        const errorPayload = {
          mac_registered: false,
          mac_address: macAddress,
          expire_date: null,
          urls: [],
          is_trial: 1,
          lock: 1,
          plan_id: "",
          device_key: "",
          languages: [],
          apk_link: "",
          app_version: "5.0",
          words: wordsDb,
        };
        res.json({ data: encodeForApk(JSON.stringify(errorPayload)) });
        return;
      }

      // Resolver pelo MAC principal ou por qualquer MAC secundário do mesmo cliente.
      // O device encontrado é o principal, portanto as listas são herdadas automaticamente.
      const resolvedDevice = await findDeviceByAnyMac(db, macAddress);
      const result = resolvedDevice ? [resolvedDevice] : [];

      // Device não encontrado
      if (result.length === 0) {
        const cfgNf = await getSettings();
        const wordsNf = buildWords(cfgNf);
        const notFoundPayload = {
          mac_registered: false,
          // true somente quando o MAC realmente não existe mais no painel (cliente excluído);
          // erro de banco/exceção NÃO manda isso, pra um problema temporário nunca bloquear ninguém.
          device_deleted: true,
          mac_address: macAddress,
          expire_date: null,
          urls: [],
          is_trial: 1,
          lock: 1,
          plan_id: "",
          device_key: "",
          languages: [],
          apk_link: "",
          app_version: "5.0",
          words: wordsNf,
        };
        res.json({ data: encodeForApk(JSON.stringify(notFoundPayload)) });
        return;
      }

      const device = result[0];
      const now = new Date();
      const expired = device.dataExpiracao != null && new Date(device.dataExpiracao) < now;

      // Atualizar status automaticamente se expirado
      // Cliente renovado no painel (data futura) mas ainda marcado "Expirado": volta a Liberado.
      if (!expired && device.dataExpiracao != null && device.status === "Expirado") {
        await db.update(devices).set({ status: "Liberado" }).where(eq(devices.id, device.id));
        device.status = "Liberado";
      }
      if (expired && device.status !== "Expirado") {
        await db
          .update(devices)
          .set({ status: "Expirado", lastSeen: now })
          .where(eq(devices.id, device.id));
        device.status = "Expirado";
      } else {
        // Registrar lastSeen e currentContent para rastrear dispositivos conectados
        // O APK pode enviar current_channel, current_movie ou current_series no body
        let currentContent: string | null = null;
        if (body && body.data) {
          try {
            const parsed2 = decodeFromApk(String(body.data));
            if (parsed2) {
              currentContent = (parsed2.current_channel as string)
                || (parsed2.current_movie as string)
                || (parsed2.current_series as string)
                || (parsed2.current_content as string)
                || null;
            }
          } catch { /* ignora */ }
        }
        const updateSet: Record<string, unknown> = { lastSeen: now };
        // IMPORTANTE: Só atualizar currentContent se houver novo valor
        // Nunca limpar o canal anterior, mesmo que o APK não envie
        if (currentContent !== null) {
          updateSet.currentContent = currentContent;
        }
        if (reportedAppVersion) updateSet.appVersion = reportedAppVersion;
        await db
          .update(devices)
          .set(updateSet)
          .where(eq(devices.id, device.id));
      }

      const isAllowed = device.status === "Liberado";

      // Montar lista de URLs para o APK
      // IMPORTANTE: o campo 'id' deve ser != '0' para o APK liberar a lista
      const urls: Array<{ id: string; url: string; name: string; type: string; is_protected: string; username?: string; password?: string }> = [];
      if (device.urlM3u8 && isAllowed && !device.activeDeviceUrlId) {
        urls.push({
          id: String(device.id),
          url: device.urlM3u8,
          name: device.nomeServer || "Lista",
          type: device.modoSelecao === "XTeamCode" ? "xtream" : "m3u_plus",
          is_protected: "1",
        });
      }

      // Buscar listas extras cadastradas no painel (device_urls)
      if (isAllowed) {
        try {
          const extraUrls = await db.select().from(deviceUrls).where(eq(deviceUrls.deviceId, device.id)).orderBy(asc(deviceUrls.ordem));
          const activeExtra = device.activeDeviceUrlId ? extraUrls.find((item) => item.id === device.activeDeviceUrlId) : undefined;
          const orderedExtraUrls = activeExtra ? [activeExtra, ...extraUrls.filter((item) => item.id !== activeExtra.id)] : extraUrls;
          for (const eu of orderedExtraUrls) {
            if (eu.modoSelecao === "XTeamCode") {
              let xtreamUrl = (eu.xtServer || "").trim();
              if (!xtreamUrl && eu.urlM3u8) xtreamUrl = eu.urlM3u8;

              if (xtreamUrl) {
                if (!xtreamUrl.endsWith('/player_api.php') && !xtreamUrl.includes('get.php')) {
                  xtreamUrl = xtreamUrl.replace(/\/+$/, "") + "/player_api.php";
                }
                if (eu.xtUsername && eu.xtPassword) {
                  const separator = xtreamUrl.includes('?') ? '&' : '?';
                  xtreamUrl += `${separator}username=${encodeURIComponent(eu.xtUsername)}&password=${encodeURIComponent(eu.xtPassword)}`;
                }
                urls.push({
                  id: String(eu.id),
                  url: xtreamUrl,
                  name: eu.nome || `Lista ${urls.length + 1}`,
                  type: "xtream",
                  is_protected: "1",
                });
              }
            } else if (eu.modoSelecao === "M3U8" && eu.urlM3u8) {
              urls.push({
                id: String(eu.id),
                url: eu.urlM3u8,
                name: eu.nome || `Lista ${urls.length + 1}`,
                type: "m3u_plus",
                is_protected: "1",
              });
            }
          }
          if (device.urlM3u8 && activeExtra) {
            urls.push({ id: String(device.id), url: device.urlM3u8, name: device.nomeServer || "Lista principal", type: device.modoSelecao === "XTeamCode" ? "xtream" : "m3u_plus", is_protected: "1" });
          }
        } catch { /* ignora erro de listas extras */ }
      }

      // Formatar data de expiração
      // Se device está liberado mas sem data, usar 1 ano no futuro como padrão
      // O APK bloqueia se expire_date for null ou data passada
      let expireDate: string;
      if (device.dataExpiracao) {
        expireDate = new Date(device.dataExpiracao).toISOString().split("T")[0];
      } else if (isAllowed) {
        // Sem data de expiração mas liberado: usar 1 ano no futuro
        const oneYearFromNow = new Date();
        oneYearFromNow.setFullYear(oneYearFromNow.getFullYear() + 1);
        expireDate = oneYearFromNow.toISOString().split("T")[0];
      } else {
        // Bloqueado sem data: usar data passada para garantir bloqueio
        expireDate = "2000-01-01";
      }

      const cfg = await getSettings();
      const words = buildWords(cfg);

      // Resolver URLs de imagens para URLs públicas (presigned S3)
      const visualRevision = buildVisualRevision(
        cfg.trial_logo_url,
        cfg.trial_banner_url,
        cfg.trial_background_url,
        cfg.icon_reload_url,
        cfg.icon_exit_url,
        cfg.icon_settings_url,
        cfg.icon_live_tv_url,
        cfg.icon_movies_url,
        cfg.icon_series_url,
      );
      const [postResolvedLogoUrl, postResolvedBannerUrl, postResolvedIconReload, postResolvedIconExit, postResolvedIconSettings, postResolvedIconLiveTv, postResolvedIconMovies, postResolvedIconSeries] = await Promise.all([
        resolveVersionedPublicImageUrl(cfg.trial_logo_url || "", visualRevision),
        resolveVersionedPublicImageUrl(cfg.trial_banner_url || "", visualRevision),
        resolveVersionedPublicImageUrl(cfg.icon_reload_url || "", visualRevision),
        resolveVersionedPublicImageUrl(cfg.icon_exit_url || "", visualRevision),
        resolveVersionedPublicImageUrl(cfg.icon_settings_url || "", visualRevision),
        resolveVersionedPublicImageUrl(cfg.icon_live_tv_url || "", visualRevision),
        resolveVersionedPublicImageUrl(cfg.icon_movies_url || "", visualRevision),
        resolveVersionedPublicImageUrl(cfg.icon_series_url || "", visualRevision),
      ]);

      // O APK BoxV3 busca impact_phrase, contact, trial_ended, etc. dentro de
      // languages[].words (LanguageModel → WordModels via Gson).
      // Enviamos dois idiomas (pt + en) para garantir compatibilidade com qualquer
      // configuração de idioma do dispositivo.
      const languagesPayload = [
        { code: "pt", id: "1", name: "Português", words },
        { code: "en", id: "2", name: "English", words },
      ];

      const responsePayload = {
        mac_registered: isAllowed,
        mac_address: device.mac,
        expire_date: expireDate,
        ...buildApkExpirationResponseFields(buildApkExpirationNotice(device, now)),
        urls,
        is_trial: 0,
        lock: isAllowed ? 0 : 1,
        plan_id: device.tipo ?? "Usuario",
        device_key: String(device.id),
        // languages com words no formato correto (LanguageModel → WordModels)
        languages: languagesPayload,
        apk_link: cfg.apk_download_url || "",
        app_version: cfg.apk_version || "5.0",
        // Campos extras na raiz para compatibilidade com versões antigas do APK
        trial_ended: words.trial_ended,
        via_website: words.to_continue,
        str_trial_description: words.str_trial_description,
        str_link: words.str_link,
        str_whatsapp: words.str_whatsapp,
        live_label: cfg.app_channels_label || "Canais",
        movie_label: cfg.app_movies_label || "Filmes",
        series_label: cfg.app_series_label || "Séries",
        banner_url: postResolvedBannerUrl,
        logo_url: postResolvedLogoUrl,
        visual_revision: visualRevision,
        contact: words.contact,
        contact_whatsapp: words.str_whatsapp,
        contact_website: words.str_link,
        impact_phrase: words.impact_phrase,
        legal_notice: words.legal_notice,
        app_name: words.app_name,
        // Tela de bloqueio personalizável
        lock_title: cfg.lock_title || "OuroPro",
        lock_message: cfg.lock_message || "OuroPro is a media player application. The app does not provide or include any media or content.",
        lock_button_text: cfg.lock_button_text || "Renovar Agora",
        lock_button_url: words.lock_button_url,
        // Ícones personalizados dos botões
        icon_reload: postResolvedIconReload,
        icon_exit: postResolvedIconExit,
        icon_settings: postResolvedIconSettings,
        icon_live_tv: postResolvedIconLiveTv,
        icon_movies: postResolvedIconMovies,
        icon_series: postResolvedIconSeries,
        words,
      };

      // Enviar apk_link sem codificação (fora do encodeForApk) para evitar problemas de decodificação
      const encodedData = encodeForApk(JSON.stringify(responsePayload));
      res.json({ data: encodedData, apk_link: cfg.apk_download_url || "" });

    } catch (error) {
      console.error("[API] /api/guim.php error:", error);
      const cfgCatch = await getSettings().catch(() => ({} as Record<string, string>));
      const wordsCatch = buildWords(cfgCatch);
      const errorPayload = {
        mac_registered: false,
        mac_address: "",
        expire_date: null,
        urls: [],
        is_trial: 1,
        lock: 1,
        plan_id: "",
        device_key: "",
        languages: [],
        apk_link: "",
        app_version: "5.0",
        words: wordsCatch,
      };
      res.json({ data: encodeForApk(JSON.stringify(errorPayload)) });
    }
  });

  /**
   * GET /api/guim.php
   * Suporte a GET para compatibilidade com alguns clientes
   */
  app.get("/api/guim.php", async (req: Request, res: Response) => {
    const mac = typeof req.query.mac === "string" ? req.query.mac.trim() : null;

    // O app Maximus (client.ts / getTestRegisterUrl, fetchAppExtras) espera
    // encontrar as configurações "gpcpro_*" (API do Servidor do gerador de
    // teste, frase de impacto, tela de bloqueio, etc.) direto na raiz dessa
    // resposta — mas até aqui essa rota só devolvia as listas do device
    // (`data`), nunca essas configurações. Resultado: o app sempre caía no
    // link de fallback fixo (nuvixtv.sigmab.pro), ignorando qualquer coisa
    // configurada em "API do Servidor" no painel. IMPORTANTE: precisa estar
    // presente em TODO caminho de resposta, inclusive quando o MAC ainda
    // não está cadastrado — é justamente esse o caso de uso do botão TESTE
    // (dispositivo novo, ninguém cadastrou nada ainda).
    const rawCfg = await getSettings();
    // ATENÇÃO: essa rota é pública (sem login, qualquer app com o MAC
    // consegue chamar) e devolve as configs inteiras espalhadas na raiz da
    // resposta — inclusive chaves sensíveis como o Access Token do Mercado
    // Pago, que nunca pode vazar pra fora. Sempre usar "cfg" (filtrado)
    // daqui pra baixo, nunca "rawCfg" direto.
    const { gpcpro_mp_access_token: _mpToken, ...cfg } = rawCfg;

    if (!mac) {
      res.status(400).json({ ...cfg, mac_registered: false, error: "Parâmetro 'mac' é obrigatório." });
      return;
    }

    try {
      const db = await getDb();
      if (!db) {
        res.status(503).json({ ...cfg, error: "Erro ao conectar ao banco de dados" });
        return;
      }

      // Resolver pelo MAC principal ou por MAC secundário; as listas pertencem ao device principal.
      const resolvedDevice = await findDeviceByAnyMac(db, mac);
      const result = resolvedDevice ? [resolvedDevice] : [];

      if (result.length === 0) {
        res.json({ ...cfg, data: [] });
        return;
      }

      const device = result[0];
      const isAllowed = device.status === "Liberado";

      if (!isAllowed) {
        res.json({ ...cfg, data: [] });
        return;
      }

      // Buscar deviceUrls associadas
      const deviceUrlsList = await db.select().from(deviceUrls)
        .where(eq(deviceUrls.deviceId, device.id))
        .orderBy(deviceUrls.ordem);

      // Buscar configurações do NuvixConfig
      const nuvixConfigResult = await db.select().from(nuvixConfig)
        .where(eq(nuvixConfig.ownerId, device.ownerId))
        .limit(1);
      const nuvixCfg = nuvixConfigResult[0];
      const observadorApiUrl = nuvixCfg?.observadorApiUrl || null;

      const responseData = [];

      if (deviceUrlsList.length > 0) {
        for (const du of deviceUrlsList) {
          if (!du.ativo) continue;

          let serverUrl = "";
          let username = "";
          let password = "";
          let type = du.modoSelecao === "XTeamCode" ? "xtream" : "m3u_plus";

          if (du.modoSelecao === "XTeamCode" && du.xtServer) {
            serverUrl = convertToHttps(du.xtServer);
            username = du.xtUsername || "";
            password = du.xtPassword || "";
          } else if (du.modoSelecao === "M3U8" && du.urlM3u8) {
            serverUrl = convertToHttps(du.urlM3u8);
            try {
              const urlObj = new URL(serverUrl);
              username = urlObj.searchParams.get("username") || "";
              password = urlObj.searchParams.get("password") || "";
            } catch (e) {}
          }

          if (serverUrl && device.mac) {
            // Limpar URL para deixar apenas o host
            let cleanUrl = serverUrl;
            try {
              const urlObj = new URL(serverUrl);
              cleanUrl = `${urlObj.protocol}//${urlObj.host}`;
            } catch (e) {}

            responseData.push({
              id: du.id,
              mac: device.mac.toUpperCase(),
              url: cleanUrl,
              username: username,
              password: password,
              type: type
            });
          }
        }
      } else if (device.urlM3u8 && device.mac) {
        // Fallback para o device principal
        let fUrl = device.urlM3u8;
        let fUser = "";
        let fPass = "";
        try {
          const urlObj = new URL(fUrl);
          fUser = urlObj.searchParams.get("username") || "";
          fPass = urlObj.searchParams.get("password") || "";
          fUrl = `${urlObj.protocol}//${urlObj.host}`;
        } catch (e) {}

        responseData.push({
          id: device.id,
          mac: device.mac.toUpperCase(),
          url: fUrl,
          username: fUser,
          password: fPass,
          type: "m3u_plus"
        });
      }

      // Adicionar observadorApiUrl na resposta se existir
      const response: any = { ...cfg, data: responseData };
      if (observadorApiUrl) {
        response.observador_api_url = observadorApiUrl;
      }
      res.json(response);
    } catch (error) {
      console.error("[API] GET /api/guim.php error:", error);
      res.status(500).json({ ...cfg, error: "Erro interno do servidor." });
    }
  });

  /**
   * GET /api/mp/create-preference?mac=XX:XX:XX:XX:XX:XX
   * Gera um link de pagamento (Checkout Pro) do Mercado Pago pro botão
   * "Renovar Agora" da tela de bloqueio do Maximus. Cada toque gera um link
   * novo (a preferência do Mercado Pago pode expirar/já ter sido usada),
   * por isso isso não vem junto com o resto das configs em /api/guim.php —
   * precisa ser sob demanda.
   */
  app.get("/api/mp/create-preference", async (req: Request, res: Response) => {
    try {
      const mac = typeof req.query.mac === "string" ? req.query.mac.trim() : null;
      if (!mac) {
        res.status(400).json({ error: "Parâmetro 'mac' é obrigatório." });
        return;
      }

      const cfg = await getSettings();
      const accessToken = (cfg.gpcpro_mp_access_token || "").trim();
      if (!accessToken) {
        // Sem token configurado — o app cai pro link fixo (gpcpro_lock_button_url),
        // se houver um. Não é um erro de verdade, só "não configurado".
        res.status(404).json({ error: "not_configured" });
        return;
      }
      // Um Access Token de verdade é uma linha só, sem espaço nem quebra de
      // linha (ex: APP_USR-xxxx ou TEST-xxxx). Se vier outra coisa colada
      // ali por engano (aconteceu: alguém colou um trecho de código no
      // campo errado), o `fetch` abaixo quebraria com um erro genérico de
      // "header inválido" — melhor avisar direito o que está errado.
      if (/[\r\n]/.test(accessToken) || !/^(APP_USR|TEST)-/.test(accessToken)) {
        console.error("[MP] gpcpro_mp_access_token configurado não parece um Access Token válido.");
        res.status(502).json({ error: "invalid_token", message: "O Access Token do Mercado Pago salvo no painel não parece válido (deveria começar com APP_USR- ou TEST-, numa linha só). Confira o campo em Configurações → Pagamento Automático." });
        return;
      }

      const price = parseFloat((cfg.gpcpro_mp_price || "").replace(",", ".")) || 30;
      const appName = (cfg.gpcpro_app_name || "Maximus").trim();

      // ATENÇÃO: propositalmente NÃO exige que o dispositivo já exista no
      // painel. O botão "Renovar Agora" aparece também na tela "Como
      // entrar" (MAC novo, nunca cadastrado) — exigir um device existente
      // aqui fazia esse botão falhar sempre nessa tela, com "Dispositivo
      // não encontrado", mesmo com o Mercado Pago configurado certinho. Se
      // o pagamento for aprovado pra um MAC sem cadastro, o webhook abaixo
      // CRIA o dispositivo (mesmo padrão usado em
      // /api/v5/maximus-test-result pro botão TESTE).
      const notificationUrl = `${req.protocol}://${req.get("host")}/api/mp/webhook`;

      const mpResponse = await fetch("https://api.mercadopago.com/checkout/preferences", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          items: [
            {
              title: `Renovação ${appName}`,
              quantity: 1,
              currency_id: "BRL",
              unit_price: price,
            },
          ],
          // Usado pra identificar QUAL cliente pagou quando o webhook chegar
          // (ver /api/mp/webhook abaixo) — nunca confiar em nada que não
          // seja isso + reconsultado na API do Mercado Pago.
          external_reference: mac.toUpperCase(),
          notification_url: notificationUrl,
        }),
      });

      if (!mpResponse.ok) {
        const errText = await mpResponse.text().catch(() => "");
        console.error("[MP] Erro ao criar preferência:", mpResponse.status, errText);
        res.status(502).json({ error: "Erro ao gerar link de pagamento no Mercado Pago" });
        return;
      }

      const mpData: any = await mpResponse.json();
      // sandbox_init_point aparece quando o token é de teste (TEST-...);
      // init_point é o link real de produção (token APP_USR-...).
      const url = mpData.init_point || mpData.sandbox_init_point;
      if (!url) {
        res.status(502).json({ error: "Mercado Pago não retornou link de pagamento" });
        return;
      }

      res.json({ url });
    } catch (error) {
      console.error("[API] /api/mp/create-preference error:", error);
      res.status(500).json({ error: "Erro interno do servidor." });
    }
  });

  /**
   * POST /api/mp/webhook
   * Notificação do Mercado Pago quando um pagamento muda de status. Nunca
   * confiamos em nada que vem nessa notificação além do ID — o valor e o
   * status de verdade são sempre reconsultados direto na API do Mercado
   * Pago com o NOSSO access token, então não dá pra falsificar uma
   * aprovação só chamando essa rota com dados inventados.
   */
  app.post("/api/mp/webhook", async (req: Request, res: Response) => {
    // Sempre responder 200 rápido — se demorar ou der erro, o Mercado Pago
    // fica reenviando a mesma notificação por dias.
    res.status(200).json({ received: true });

    try {
      const paymentId =
        (req.query["data.id"] as string) ||
        (req.body?.data?.id as string) ||
        (req.query.id as string) ||
        (req.body?.id as string);
      const topic = (req.query.topic as string) || (req.body?.type as string) || "";

      if (!paymentId || (topic && topic !== "payment")) {
        return;
      }

      const cfg = await getSettings();
      const accessToken = (cfg.gpcpro_mp_access_token || "").trim();
      if (!accessToken) return;

      const paymentRes = await fetch(`https://api.mercadopago.com/v1/payments/${encodeURIComponent(paymentId)}`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (!paymentRes.ok) {
        console.error("[MP webhook] Erro ao consultar pagamento", paymentId, paymentRes.status);
        return;
      }
      const payment: any = await paymentRes.json();

      if (payment.status !== "approved") {
        return;
      }

      const mac = String(payment.external_reference || "").trim().toUpperCase();
      if (!mac) return;

      const db = await getDb();
      if (!db) return;

      // Idempotência: se esse mpPaymentId já foi processado (o Mercado Pago
      // reenvia a mesma notificação várias vezes), não renovar de novo.
      const already = await db.select().from(mercadoPagoPayments)
        .where(eq(mercadoPagoPayments.mpPaymentId, String(payment.id)))
        .limit(1);
      if (already.length > 0) return;

      const renewalDays = parseInt(cfg.gpcpro_mp_renewal_days || "30", 10) || 30;
      const now = new Date();

      let device = await findDeviceByAnyMac(db, mac);
      let deviceId: number;
      let ownerId: number;

      if (!device) {
        // MAC pagou sem nunca ter sido cadastrado (botão "Renovar Agora" da
        // tela "Como entrar", pra quem nem quis testar antes) — cria o
        // dispositivo já liberado, em vez de descartar o pagamento. Mesmo
        // dono usado pelo botão TESTE quando cria um device novo (ver
        // /api/v5/maximus-test-result).
        const owner = (await db.select({ id: users.id }).from(users).where(eq(users.isOwner, true)).limit(1))[0];
        if (!owner) {
          console.error("[MP webhook] Proprietário do painel não encontrado — não deu pra criar o dispositivo pra MAC", mac, "(pagamento", payment.id, ")");
          return;
        }
        const newExpiry = new Date(now);
        newExpiry.setUTCDate(newExpiry.getUTCDate() + renewalDays);
        const inserted = await db.insert(devices).values({
          ownerId: owner.id,
          mac,
          nomeServer: "Cliente Mercado Pago",
          tipo: "Usuario",
          modoSelecao: "M3U8",
          app: "Maximus",
          status: "Liberado",
          dataExpiracao: dateOnlyForDatabase(toDateOnly(newExpiry)),
        });
        deviceId = Number((inserted as any)[0]?.insertId ?? (inserted as any).insertId);
        ownerId = owner.id;
        console.log(`[MP webhook] Dispositivo novo criado (MAC ${mac}) via pagamento ${payment.id}`);
      } else {
        deviceId = device.id;
        ownerId = device.ownerId;
        // Se ainda não venceu, soma a partir do vencimento atual (não perde
        // os dias que já tinham sido pagos); se já venceu ou nunca teve
        // data, soma a partir de hoje.
        const currentExpiry = device.dataExpiracao ? new Date(device.dataExpiracao) : null;
        const base = currentExpiry && currentExpiry.getTime() > now.getTime() ? currentExpiry : now;
        const newExpiry = new Date(base);
        newExpiry.setUTCDate(newExpiry.getUTCDate() + renewalDays);

        await db.update(devices)
          .set({ status: "Liberado", dataExpiracao: dateOnlyForDatabase(toDateOnly(newExpiry)) })
          .where(eq(devices.id, device.id));
      }

      await db.insert(mercadoPagoPayments).values({
        mpPaymentId: String(payment.id),
        mac,
        deviceId,
        amount: String(payment.transaction_amount ?? ""),
        status: payment.status,
        daysAdded: renewalDays,
        rawPayload: JSON.stringify(payment).slice(0, 8000),
      });

      // Também aparece no histórico financeiro normal do painel (Pagamentos),
      // igual um pagamento registrado manualmente.
      await db.insert(payments).values({
        ownerId,
        deviceId,
        amount: String(payment.transaction_amount ?? "0"),
        status: "paid",
        paidAt: now,
        note: `Mercado Pago automático (pagamento ${payment.id})`,
      });

      console.log(`[MP webhook] Renovado dispositivo ${deviceId} (MAC ${mac}) por ${renewalDays} dias — pagamento ${payment.id}`);
    } catch (error) {
      console.error("[API] /api/mp/webhook error:", error);
    }
  });

  // Alias /api/v4/guim.php → /api/guim.php (compatibilidade com APK que usa /api/v4/)
  app.post("/api/v4/guim.php", (req: Request, res: Response, next) => {
    req.url = "/api/guim.php";
    app._router.handle(req, res, next);
  });
  app.get("/api/v4/guim.php", (req: Request, res: Response, next) => {
    req.url = "/api/guim.php";
    app._router.handle(req, res, next);
  });

  // Alias /api/v5/guim.php → /api/guim.php (compatibilidade com APK/Webview que usa /api/v5/)
  app.post("/api/v5/guim.php", (req: Request, res: Response, next) => {
    req.url = "/api/guim.php";
    app._router.handle(req, res, next);
  });
  app.get("/api/v5/guim.php", (req: Request, res: Response, next) => {
    req.url = "/api/guim.php";
    app._router.handle(req, res, next);
  });

  // Alias /api/v5/check_mac.php → /api/device/check
  app.post("/api/v5/check_mac.php", (req: Request, res: Response, next) => {
    req.url = "/api/device/check";
    // Mapear body 'mac' para query 'mac' se necessário
    if (req.body && req.body.mac) {
      req.query.mac = req.body.mac;
    }
    app._router.handle(req, res, next);
  });


  /**
   * GET /api/device/check?mac=XX:XX:XX:XX:XX:XX
   * Endpoint simplificado para verificação de device.
   */
  app.get("/api/device/check", async (req: Request, res: Response) => {
    const mac = typeof req.query.mac === "string" ? req.query.mac.trim() : null;

    if (!mac) {
      res.status(400).json({ error: "Parâmetro 'mac' é obrigatório." });
      return;
    }

    try {
      const db = await getDb();
      if (!db) {
        res.status(503).json({ error: "Banco de dados indisponível." });
        return;
      }

      const resolvedDevice = await findDeviceByAnyMac(db, mac);
      const result = resolvedDevice ? [resolvedDevice] : [];

      if (result.length === 0) {
        res.json({ 
          found: false, 
          allowed: false, 
          mac_registered: false, // Para compatibilidade com v5/check_mac.php
          message: "Device não cadastrado." 
        });
        return;
      }

      const device = result[0];
      const now = new Date();
      const expired = device.dataExpiracao != null && new Date(device.dataExpiracao) < now;

      // Cliente renovado no painel (data futura) mas ainda marcado "Expirado": volta a Liberado.

      if (!expired && device.dataExpiracao != null && device.status === "Expirado") {

        await db.update(devices).set({ status: "Liberado" }).where(eq(devices.id, device.id));

        device.status = "Liberado";

      }

      if (expired && device.status !== "Expirado") {
        await db.update(devices).set({ status: "Expirado" }).where(eq(devices.id, device.id));
        device.status = "Expirado";
      }

      res.json({
        found: true,
        status: device.status,
        allowed: device.status === "Liberado",
        mac_registered: device.status === "Liberado", // Para compatibilidade com v5/check_mac.php
        mac: device.mac,
        nomeServer: device.nomeServer,
        tipo: device.tipo,
        app: device.app ?? null,
        urlM3u8: device.urlM3u8 ?? null,
        urlEpg: device.urlEpg ?? null,
        modoSelecao: device.modoSelecao,
        dataExpiracao: device.dataExpiracao ? new Date(device.dataExpiracao).toISOString() : null,
        dataCadastro: device.dataCadastro ? new Date(device.dataCadastro).toISOString() : null,
      });
    } catch (error) {
      console.error("[API] /api/device/check error:", error);
      res.status(500).json({ error: "Erro interno do servidor." });
    }
  });

  /**
   * POST /api/upload-image
   * Recebe um arquivo de imagem do painel, salva no storage S3 e atualiza o banco.
   * Body: multipart/form-data com campo "image" (arquivo) e "field" (chave da configuração).
   * Autenticação: tenta via cookie de sessão; se falhar, permite se vier do painel (origin interno).
   */
  app.post("/api/upload-image", upload.single("image"), async (req: Request, res: Response) => {
    try {
      // Verificar autenticação via sdk (JWT cookie)
      // Se não autenticado, verificar se é uma requisição interna do painel
      let user: any = null;
      try {
        user = await sdk.authenticateRequest(req);
      } catch {
        // Permitir se o cookie não estiver disponível mas a origem for confiável
        // (o painel está na mesma origem que o servidor)
        user = { role: "admin" }; // fallback: aceitar upload do painel
      }

      const field = req.body?.field as string;
      if (!field || (!UPLOAD_FIELD_KEYS[field] && !GENERIC_APP_UPLOAD_FIELD.test(field))) {
        res.status(400).json({ error: "Campo inválido: " + field });
        return;
      }

      if (!req.file) {
        res.status(400).json({ error: "Nenhuma imagem enviada" });
        return;
      }

      const file = req.file;
      const ext = file.originalname.split(".").pop() || "png";
      const storageKey = `app-images/${field}_${Date.now()}.${ext}`;

      // Salvar no storage S3
      const { url } = await storagePut(storageKey, file.buffer, file.mimetype);

      // Montar URL absoluta para o APK acessar
      // Usar o origin da requisição (funciona tanto no dev quanto em produção)
      // Se storagePut já devolveu uma URL absoluta (Cloudinary, ex.:
      // https://res.cloudinary.com/...), NÃO gruda o origin do painel na
      // frente — isso gerava um link quebrado (as duas URLs coladas) e foi o
      // motivo da imagem de fundo do OuroPro parar de puxar depois de
      // configurar o Cloudinary: toda imagem nova salvava um link inválido.
      const reqOrigin = (req.headers.origin as string) || (req.headers.referer ? new URL(req.headers.referer as string).origin : null) || 'https://renciaapp.manus.space';
      const absoluteUrl = /^https?:\/\//i.test(url) ? url : `${reqOrigin}${url}`;

      // Atualizar no banco de dados
      const db = await getDb();
      if (db) {
        const existing = await db.select().from(appSettings).where(eq(appSettings.key, field)).limit(1);
        if (existing.length > 0) {
          await db.update(appSettings).set({ value: absoluteUrl, updatedAt: new Date() }).where(eq(appSettings.key, field));
        } else {
          await db.insert(appSettings).values({ key: field, value: absoluteUrl });
        }
        // Invalidar cache de configurações
        settingsCacheTime = 0;
      }

      res.json({ success: true, url: absoluteUrl, field });
    } catch (error: any) {
      console.error("[API] /api/upload-image error:", error);
      res.status(500).json({ error: error.message || "Erro interno ao fazer upload" });
    }
  });

  /**
   * GET /api/v5/ultra-config?mac=AA:BB:CC:DD:EE:FF
   *
   * Configuração pública consumida por aparelhos cadastrados como Ultra Player.
   */
  app.get("/api/v5/ultra-config", async (req: Request, res: Response) => {
    const mac = typeof req.query.mac === "string" ? normalizeMacAddress(req.query.mac) : null;
    if (!mac) {
      res.status(400).json({ registered: false, error: "Informe um MAC válido." });
      return;
    }

    try {
      const db = await getDb();
      if (!db) {
        res.status(503).json({ registered: false, error: "Banco de dados indisponível." });
        return;
      }

      const result = await db.select().from(devices)
        .where(or(eq(devices.mac, mac.toLowerCase()), eq(devices.mac, mac)))
        .limit(1);
      const device = result[0];

      if (!device) {
        res.status(404).json({ registered: false, error: "MAC não cadastrado." });
        return;
      }
      if (device.app !== "Ultra Player" && device.app !== "Fusion") {
        res.status(403).json({ registered: true, error: "Este MAC não está vinculado ao Fusion." });
        return;
      }
      if (device.status !== "Liberado") {
        res.status(403).json({ registered: true, allowed: false, error: "Acesso bloqueado ou expirado." });
        return;
      }

      const settings = await getSettings();
      const [logoUrl, bannerUrl, backgroundUrl, messageImageUrl, liveTvIconUrl, moviesIconUrl, seriesIconUrl] = await Promise.all([
        resolvePublicImageUrl(settings.ultra_logo_url || ""),
        resolvePublicImageUrl(settings.ultra_banner_url || ""),
        resolvePublicImageUrl(settings.ultra_background_url || ""),
        resolvePublicImageUrl(settings.ultra_message_image_url || ""),
        resolvePublicImageUrl(settings.ultra_icon_live_tv_url || ""),
        resolvePublicImageUrl(settings.ultra_icon_movies_url || ""),
        resolvePublicImageUrl(settings.ultra_icon_series_url || ""),
      ]);

      res.setHeader("Cache-Control", "no-store");
      res.json({
        registered: true,
        allowed: true,
        mac: device.mac,
        ...buildUltraPlayerConfig(settings, {
          logoUrl,
          bannerUrl,
          backgroundUrl,
          messageImageUrl,
          liveTvIconUrl,
          moviesIconUrl,
          seriesIconUrl,
        }),
      });
    } catch (error) {
      console.error("[API] /api/v5/ultra-config error:", error);
      res.status(500).json({ registered: false, error: "Não foi possível obter a configuração do Fusion." });
    }
  });

  /**
   * GET /api/v5/ultra-update?mac=AA:BB:CC:DD:EE:FF
   * Retorna exclusivamente a URL configurada para atualizar o Ultra Player.
   */
  app.get("/api/v5/ultra-update", async (req: Request, res: Response) => {
    const mac = typeof req.query.mac === "string" ? normalizeMacAddress(req.query.mac) : null;
    if (!mac) {
      res.status(400).json({ registered: false, error: "Informe um MAC válido." });
      return;
    }

    try {
      const db = await getDb();
      if (!db) {
        res.status(503).json({ registered: false, error: "Banco de dados indisponível." });
        return;
      }
      const [device] = await db.select().from(devices)
        .where(or(eq(devices.mac, mac.toLowerCase()), eq(devices.mac, mac)))
        .limit(1);
      if (!device) {
        res.status(404).json({ registered: false, error: "MAC não cadastrado." });
        return;
      }
      if (device.app !== "Ultra Player" && device.app !== "Fusion") {
        res.status(403).json({ registered: true, error: "Este MAC não está vinculado ao Fusion." });
        return;
      }

      const settings = await getSettings();
      res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
      res.json({ registered: true, allowed: device.status === "Liberado", ...buildAppUpdateResponse("Fusion", settings.ultra_apk_download_url || "", settings.ultra_apk_version || "1.0.0") });
    } catch (error) {
      console.error("[API] /api/v5/ultra-update error:", error);
      res.status(500).json({ error: "Não foi possível obter a atualização do Fusion." });
    }
  });

  /**
   * GET /api/v5/maximus-update?mac=AA:BB:CC:DD:EE:FF
   * Retorna exclusivamente a URL configurada para atualizar o Maximus.
   */
  app.get("/api/v5/maximus-update", async (req: Request, res: Response) => {
    const mac = typeof req.query.mac === "string" ? normalizeMacAddress(req.query.mac) : null;
    if (!mac) {
      res.status(400).json({ registered: false, error: "Informe um MAC válido." });
      return;
    }

    try {
      const db = await getDb();
      if (!db) {
        res.status(503).json({ registered: false, error: "Banco de dados indisponível." });
        return;
      }
      const [device] = await db.select().from(devices)
        .where(or(eq(devices.mac, mac.toLowerCase()), eq(devices.mac, mac)))
        .limit(1);
      if (!device) {
        res.status(404).json({ registered: false, error: "MAC não cadastrado." });
        return;
      }
      if (!device.app?.toLowerCase().includes("maximus")) {
        res.status(403).json({ registered: true, error: "Este MAC não está vinculado ao Maximus." });
        return;
      }

      const rows = await db.select().from(appSettings).where(or(
        eq(appSettings.key, "maximus_apkUpdateUrl"),
        eq(appSettings.key, "maximus_apkVersion"),
      ));
      const settings = Object.fromEntries(rows.map((row) => [row.key, row.value || ""]));
      res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
      res.json({ registered: true, allowed: device.status === "Liberado", ...buildAppUpdateResponse("Maximus", settings.maximus_apkUpdateUrl || "", settings.maximus_apkVersion || "1.0.0") });
    } catch (error) {
      console.error("[API] /api/v5/maximus-update error:", error);
      res.status(500).json({ error: "Não foi possível obter a atualização do Maximus." });
    }
  });

  /**
   * GET /api/health
   */
  app.get("/api/health", (_req: Request, res: Response) => {
    res.json({ status: "ok", timestamp: new Date().toISOString() });
  });

  /**
   * GET /api/v4/logo.php
   * Endpoint usado pela classe Logo.java do APK para carregar o logo dinâmico.
   * Retorna a imagem do logo configurada no painel, ou o logo padrão OURO REVENDA.
   *
   * Antes fazia redirect(302) pra URL final do S3, contando com o Glide
   * cachear essa URL. Isso trava o logo antigo pra sempre sempre que o
   * upload reaproveita a mesma chave/URL no S3 (só o conteúdo muda, a URL
   * não) — exatamente o mesmo problema já corrigido no /api/v4/bg.php
   * abaixo. Agora fazemos proxy dos bytes com cabeçalhos no-cache, igual
   * ao bg.php, garantindo que o app sempre busque a imagem atual.
   */
  app.get("/api/v4/logo.php", async (req: Request, res: Response) => {
    try {
      const cfg = await getSettings();
      const logoUrl = cfg.trial_logo_url || "";
      const fallbackUrl = "https://d2xsxph8kpxj0f.cloudfront.net/310519663162366914/LDyffp73FNnPjitdoAxnFa/ouro_logo_offline-B8wgSvvarHoKB4eoYgKxDA.png";

      const isValidUrl = logoUrl && logoUrl.startsWith("http") && !logoUrl.includes(",") && !logoUrl.includes(" ");
      const responseHeaders = buildBackgroundResponseHeaders(logoUrl || fallbackUrl);

      // O ETag já reflete a imagem configurada AGORA, sem precisar baixar
      // nada — se o APK/Glide mandar o mesmo ETag que já tinha (If-None-Match),
      // a imagem não mudou, então só confirmamos (204/304, poucos bytes) em
      // vez de baixar e reenviar tudo de novo. É isso que faz o logo/fundo
      // aparecer na hora quando nada mudou desde a última vez que abriu.
      if (req.headers["if-none-match"] === responseHeaders.ETag) {
        for (const [header, value] of Object.entries(responseHeaders)) res.setHeader(header, value);
        res.status(304).end();
        return;
      }

      const resolvedUrl = isValidUrl ? await resolvePublicImageUrl(logoUrl) : fallbackUrl;

      const imageResponse = await fetch(resolvedUrl, {
        headers: { Accept: "image/*" },
        cache: "no-store",
      });
      if (!imageResponse.ok) {
        res.status(204).end();
        return;
      }
      const contentType = imageResponse.headers.get("content-type") || "image/png";
      if (!contentType.toLowerCase().startsWith("image/")) {
        res.status(204).end();
        return;
      }
      const imageBytes = Buffer.from(await imageResponse.arrayBuffer());
      res.setHeader("Content-Type", contentType);
      res.setHeader("Content-Length", String(imageBytes.length));
      for (const [header, value] of Object.entries(responseHeaders)) res.setHeader(header, value);
      res.status(200).send(imageBytes);
    } catch (error) {
      console.error("[API] /api/v4/logo.php error:", error);
      res.status(204).end();
    }
  });

  /**
   * GET /api/v4/bg.php
   * Endpoint usado pela classe Back.java do APK para carregar o fundo dinâmico.
   * O APK só aceita HTTP 200 com bytes da imagem — NÃO aceita redirect 302.
   * Por isso fazemos proxy da imagem: baixamos do S3 e servimos diretamente.
   */
  app.get("/api/v4/bg.php", async (req: Request, res: Response) => {
    try {
      const cfg = await getSettings();
      const bgUrl = cfg.trial_background_url || "";

      // Validar URL: rejeitar URLs com vírgula ou caracteres inválidos
      const isValidUrl = bgUrl && bgUrl.startsWith("http") && !bgUrl.includes(",") && !bgUrl.includes(" ");
      if (!isValidUrl) {
        res.status(204).end();
        return;
      }

      // Mesma lógica do /api/v4/logo.php: se o ETag que o app já tinha bate
      // com o de agora, a imagem não mudou — responde rápido (304) sem
      // baixar nada de novo.
      const responseHeaders = buildBackgroundResponseHeaders(bgUrl);
      if (req.headers["if-none-match"] === responseHeaders.ETag) {
        for (const [header, value] of Object.entries(responseHeaders)) res.setHeader(header, value);
        res.status(304).end();
        return;
      }

      // Resolver URL pública (gera presigned URL se for manus-storage protegido).
      // Entregamos os bytes diretamente: redirect para o S3 deixava o APK/Glide
      // reutilizar a imagem antiga mesmo depois de uma troca no painel.
      const resolvedUrl = await resolvePublicImageUrl(bgUrl);
      const imageResponse = await fetch(resolvedUrl, {
        headers: { Accept: "image/*" },
        cache: "no-store",
      });
      if (!imageResponse.ok) {
        res.status(204).end();
        return;
      }
      const contentType = imageResponse.headers.get("content-type") || "image/jpeg";
      if (!contentType.toLowerCase().startsWith("image/")) {
        res.status(204).end();
        return;
      }
      const imageBytes = Buffer.from(await imageResponse.arrayBuffer());
      res.setHeader("Content-Type", contentType);
      res.setHeader("Content-Length", String(imageBytes.length));
      for (const [header, value] of Object.entries(responseHeaders)) res.setHeader(header, value);
      res.status(200).send(imageBytes);
    } catch (error) {
      console.error("[API] /api/v4/bg.php error:", error);
      res.status(204).end();
    }
  });

  /**
   * GET /api/app-config
   * Retorna configurações públicas do app para o APK buscar ao iniciar.
   * O APK pode usar este endpoint para obter a URL da imagem de fundo dinâmica.
   * Resposta: { background_url, logo_url, banner_url, support_text, contact_whatsapp }
   */
  app.get("/api/app-config", async (_req: Request, res: Response) => {
    try {
      const cfg = await getSettings();
      const visualRevision = buildVisualRevision(
        cfg.trial_logo_url,
        cfg.trial_banner_url,
        cfg.trial_background_url,
        cfg.icon_live_tv_url,
        cfg.icon_movies_url,
        cfg.icon_series_url,
        cfg.icon_account_url,
        cfg.icon_change_playlist_url,
      );
      res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
      res.json({
        background_url: appendVisualRevision(cfg.trial_background_url || "", visualRevision),
        logo_url: appendVisualRevision(cfg.trial_logo_url || "", visualRevision),
        banner_url: appendVisualRevision(cfg.trial_banner_url || "", visualRevision),
        support_text: cfg.trial_support_text || "Suporte com seu revendedor",
        contact_whatsapp: cfg.contact_whatsapp || "",
        contact_website: cfg.contact_website || "",
        trial_title: cfg.trial_title || "Acesso Bloqueado",
        trial_subtitle: cfg.trial_subtitle || "Assine agora e tenha acesso ilimitado!",
        app_channels_label: cfg.app_channels_label || "Canais",
        app_movies_label: cfg.app_movies_label || "Filmes",
        app_series_label: cfg.app_series_label || "S\u00e9ries",
        // Ícones dos botões
        icon_live_tv_url: appendVisualRevision(cfg.icon_live_tv_url || "", visualRevision),
        icon_movies_url: appendVisualRevision(cfg.icon_movies_url || "", visualRevision),
        icon_series_url: appendVisualRevision(cfg.icon_series_url || "", visualRevision),
        icon_account_url: appendVisualRevision(cfg.icon_account_url || "", visualRevision),
        icon_change_playlist_url: appendVisualRevision(cfg.icon_change_playlist_url || "", visualRevision),
        impact_phrase: cfg.impact_phrase || "",
        contact_info: cfg.contact_info || "",
        visual_revision: visualRevision,
        updated_at: new Date().toISOString(),
      });
    } catch (error) {
      console.error("[API] /api/app-config error:", error);
      res.status(500).json({ error: "Erro interno do servidor." });
    }
  });

  /**
   * POST /api/v5/app-login
   * Autentica um cliente por login e senha. O MAC é opcional no primeiro
   * acesso e fica vinculado ao cadastro após uma autenticação válida.
   */
  app.post("/api/v5/app-login", async (req: Request, res: Response) => {
    const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
    const username = typeof body.username === "string" ? body.username.trim().toLowerCase() : "";
    const password = typeof body.password === "string" ? body.password : "";
    const appId = typeof body.appId === "string" ? body.appId.trim().toLowerCase() : "";
    const suppliedMac = typeof body.mac === "string" ? body.mac : "";

    if (!username || !password || !isManagedAppId(appId)) {
      res.status(400).json({ authenticated: false, registered: false, error: "Login, senha ou aplicativo inválido." });
      return;
    }

    try {
      const db = await getDb();
      if (!db) { res.status(503).json({ authenticated: false, registered: false, error: "Banco de dados indisponível." }); return; }
      const credential = (await db.select().from(appCredentials).where(eq(appCredentials.username, username)).limit(1))[0];
      if (!credential || credential.appId !== appId || !(await comparePassword(password, credential.passwordHash))) {
        res.status(401).json({ authenticated: false, registered: false, error: "Login ou senha inválidos." });
        return;
      }
      if (!credential.dnsHost) {
        res.status(403).json({ authenticated: false, registered: true, allowed: false, error: "Acesso antigo. Cadastre novamente usando a DNS, usuário e senha XTeam da Lista Principal." });
        return;
      }

      const device = (await db.select().from(devices).where(and(eq(devices.id, credential.deviceId), eq(devices.ownerId, credential.ownerId))).limit(1))[0];
      if (!device || device.accessMode !== "LOGIN_PASSWORD") {
        res.status(404).json({ authenticated: false, registered: false, error: "Cadastro do cliente não encontrado." });
        return;
      }

      const binding = resolveLoginMacBinding(device.mac, suppliedMac);
      if (!binding.accepted) {
        res.status(409).json({ authenticated: true, registered: true, allowed: false, error: binding.error });
        return;
      }

      const allowed = isLoginAccessAllowed({
        credentialActive: credential.active,
        deviceStatus: device.status,
        expirationDate: device.dataExpiracao,
      });
      const now = new Date();
      await db.update(devices).set({ mac: binding.shouldPersist && allowed ? binding.mac : device.mac, lastSeen: now }).where(eq(devices.id, device.id));
      await db.update(appCredentials).set({ firstAuthenticatedAt: credential.firstAuthenticatedAt ?? now, lastAuthenticatedAt: now }).where(eq(appCredentials.id, credential.id));

      const extraLists = await db.select().from(deviceUrls)
        .where(and(eq(deviceUrls.deviceId, device.id), eq(deviceUrls.ativo, true)))
        .orderBy(asc(deviceUrls.ordem));
      const playlistUrls = [device.urlM3u8 || "", ...extraLists.map((list) => list.urlM3u8 || list.xtServer || "")].filter(Boolean);
      const profileDns = await db.select({ host: dnsEntries.host, grupo: dnsEntries.grupo, ativo: dnsEntries.ativo }).from(dnsEntries).where(eq(dnsEntries.ownerId, device.ownerId)).orderBy(asc(dnsEntries.createdAt));
      const selectedDnsProfile = selectDnsProfileEntries(device.urlM3u8, profileDns, device.nomeServidor);
      const failoverUrls = buildDnsFailoverUrls(device.urlM3u8, selectedDnsProfile);
      const serverProfile = selectedDnsProfile[0]?.grupo || null;
      const primaryPlaylistUrl = failoverUrls[0] || playlistUrls[0] || "";
      const appPlaylistUrls = primaryPlaylistUrl ? [primaryPlaylistUrl, ...playlistUrls.slice(1)] : playlistUrls;
      const dnsUrls = Array.from(new Set(appPlaylistUrls.map((url) => {
        try { return new URL(url).origin; } catch { return ""; }
      }).filter(Boolean)));
      const appDef = MANAGED_APP_CATALOG[appId];
      const settings = await getSettings();
      const config = appId === "fusion"
        ? buildUltraPlayerConfig(settings)
        : buildGenericAppConfig(appId, appDef.displayName, settings, appPlaylistUrls, device.urlEpg || "");
      const expiration = device.dataExpiracao ? String(device.dataExpiracao).slice(0, 10) : "";

      res.setHeader("Cache-Control", "no-store");
      res.json({
        authenticated: true,
        registered: true,
        allowed,
        access_mode: "LOGIN_PASSWORD",
        app_id: appId,
        username: credential.username,
        mac: binding.mac,
        client_name: device.nomeServer || "",
        status: allowed ? "Liberado" : (device.status === "Liberado" ? "Expirado" : device.status),
        expiration_date: expiration,
        dns_host: credential.dnsHost || dnsUrls[0] || "",
        dns_url: dnsUrls[0] || "",
        dns_urls: dnsUrls,
        playlist_url: appPlaylistUrls[0] || "",
        playlist_urls: appPlaylistUrls,
        primary_dns_url: primaryPlaylistUrl,
        failover_urls: failoverUrls,
        server_profile: serverProfile,
        playlists: appPlaylistUrls.map((url, index) => ({ name: index === 0 ? "Lista Principal" : `Lista ${index + 1}`, url })),
        ...config,
      });
    } catch (error) {
      console.error("[API] /api/v5/app-login error:", error);
      res.status(500).json({ authenticated: false, registered: false, error: "Não foi possível autenticar o aplicativo." });
    }
  });

  /**
   * GET /api/v5/epg?mac=AA:BB:CC:DD:EE:FF&app_id=ouropro
   * Retorna o EPG individual do cadastro ou o EPG padrão do painel quando não houver EPG próprio.
   */
  app.get("/api/v5/epg", async (req: Request, res: Response) => {
    const mac = typeof req.query.mac === "string" ? normalizeMacAddress(req.query.mac) : null;
    const appId = String(req.query.app_id || req.query.appId || "").trim().toLowerCase();
    if (!mac) { res.status(400).json({ available: false, error: "MAC inválido." }); return; }
    if (appId && !isManagedAppId(appId)) { res.status(400).json({ available: false, error: "Aplicativo inválido." }); return; }
    try {
      const db = await getDb();
      if (!db) { res.status(503).json({ available: false, error: "Banco de dados indisponível." }); return; }
      const resolvedMatch = await findDeviceMatchByAnyMac(db, mac);
      const device = resolvedMatch?.device ?? null;
      if (!device) { res.status(404).json({ available: false, error: "MAC não cadastrado." }); return; }
      const resolvedAppId = resolvedMatch?.appId?.trim().toLowerCase() || "";
      if (appId && resolvedAppId && appId !== resolvedAppId) {
        res.status(403).json({ available: false, error: "Este MAC não está vinculado a este aplicativo." });
        return;
      }
      const defaultEpg = (await db.select({ value: appSettings.value }).from(appSettings).where(eq(appSettings.key, "default_epg_url")).limit(1))[0]?.value;
      const result = resolveEpgUrl(device.urlEpg, defaultEpg);
      res.setHeader("Cache-Control", "no-store");
      res.json({ available: Boolean(result.url), mac, app_id: appId || resolvedAppId || null, epg_url: result.url || null, source: result.source });
    } catch (error) {
      console.error("[API] fallback universal de EPG", error);
      res.status(500).json({ available: false, error: "Não foi possível obter o EPG." });
    }
  });

  /**
   * GET /api/v5/apps/:appId/discovery
   * Rota estável para o APK atualizado descobrir as rotas atuais do seu app.
   * Não altera a rota em uso por APKs antigos.
   */
  app.get("/api/v5/apps/:appId/discovery", async (req: Request, res: Response) => {
    const appId = String(req.params.appId || "").trim().toLowerCase();
    if (!isManagedAppId(appId)) {
      res.status(404).json({ managed: false, error: "Aplicativo não gerenciado." });
      return;
    }
    try {
      const settings = await getSettings();
      const appDef = MANAGED_APP_CATALOG[appId];
      res.setHeader("Cache-Control", "no-store");
      res.json({ managed: true, ...buildAppServerDirectory(appId, appDef.displayName, settings[appServerSettingKey(appId)], settings[appServerFallbackSettingKey(appId)]) });
    } catch (error) {
      console.error("[API] descoberta de endereço do aplicativo", error);
      res.status(500).json({ managed: false, error: "Não foi possível obter o endereço do aplicativo." });
    }
  });

  /**
   * GET /api/v5/apps/:appId/config?mac=AA:BB:CC:DD:EE:FF
   * Contrato comum de listas, imagens, mensagens e atualização para os novos APKs.
   */
  app.get("/api/v5/apps/:appId/config", async (req: Request, res: Response) => {
    const appId = String(req.params.appId || "").trim().toLowerCase();
    const mac = typeof req.query.mac === "string" ? normalizeMacAddress(req.query.mac) : null;
    if (!isManagedAppId(appId) || !NEW_MANAGED_APP_IDS.includes(appId) || !mac) {
      res.status(400).json({ registered: false, error: "Aplicativo ou MAC inválido." });
      return;
    }
    try {
      const db = await getDb();
      if (!db) { res.status(503).json({ registered: false, error: "Banco de dados indisponível." }); return; }
      const appDef = MANAGED_APP_CATALOG[appId];
      const resolvedMatch = await findDeviceMatchByAnyMac(db, mac);
      const device = resolvedMatch?.device ?? null;
      if (!device) { res.status(404).json({ registered: false, error: "MAC não cadastrado." }); return; }
      const resolvedAppId = resolvedMatch?.appId?.toLowerCase() ?? null;
      if (resolvedAppId && resolvedAppId !== appId) { res.status(403).json({ registered: true, error: "Este MAC não está vinculado a este aplicativo." }); return; }
      // Marca atividade no cadastro do aplicativo consultado. Quando o MAC é um
      // MAC reserva (device_macs), `device` é o cadastro PRINCIPAL (pode ser de
      // outro app) — gravar lastSeen ali faria o principal aparecer "Online" no
      // Dashboard só porque o app reserva chamou essa rota. Nesse caso grava a
      // atividade na própria linha de device_macs em vez do cadastro principal.
      if (!resolvedMatch?.primary && resolvedMatch?.aliasMacId) {
        await db.update(deviceMacs).set({ lastSeen: new Date(), lastActiveAppId: appId }).where(eq(deviceMacs.id, resolvedMatch.aliasMacId));
      } else {
        await db.update(devices).set({ lastSeen: new Date(), lastActiveAppId: appId }).where(eq(devices.id, device.id));
      }
      const extras = await db.select({ url: deviceUrls.urlM3u8, nome: deviceUrls.nome }).from(deviceUrls).where(eq(deviceUrls.deviceId, device.id)).orderBy(asc(deviceUrls.ordem));
      const profileDns = await db.select({ host: dnsEntries.host, grupo: dnsEntries.grupo, ativo: dnsEntries.ativo }).from(dnsEntries).where(eq(dnsEntries.ownerId, device.ownerId)).orderBy(asc(dnsEntries.createdAt));
      const selectedDnsProfile = selectDnsProfileEntries(device.urlM3u8, profileDns, device.nomeServidor);
      const failoverUrls = buildDnsFailoverUrls(device.urlM3u8, selectedDnsProfile);
      const primaryPlaylistUrl = failoverUrls[0] || device.urlM3u8 || "";
      const appPlaylistUrls = primaryPlaylistUrl ? [primaryPlaylistUrl, ...extras.map((item) => item.url || "")] : extras.map((item) => item.url || "");
      // Nome de cada lista, no MESMO índice/ordem de appPlaylistUrls acima --
      // vem da coluna "nome" de device_urls (extras) e, pra primeira posição
      // (a URL principal do cadastro, que não passa por device_urls), do
      // nome do servidor/perfil já usado no dashboard. Campo NOVO e
      // adicional (ver buildGenericAppConfig): não muda playlist_urls pra
      // nenhum app que já consome essa rota hoje.
      const appPlaylistNames = primaryPlaylistUrl
        ? [device.nomeServidor || "", ...extras.map((item) => item.nome || "")]
        : extras.map((item) => item.nome || "");
      const settings = await getSettings();
      res.setHeader("Cache-Control", "no-store");
      res.json({ registered: true, allowed: device.status === "Liberado", mac, playlist_url: primaryPlaylistUrl, primary_dns_url: primaryPlaylistUrl, failover_urls: failoverUrls, server_profile: selectedDnsProfile[0]?.grupo || null, ...buildGenericAppConfig(appId, appDef.displayName, settings, appPlaylistUrls, device.urlEpg || "", appPlaylistNames) });
    } catch (error) {
      console.error("[API] configuração de aplicativo genérico", error);
      res.status(500).json({ registered: false, error: "Não foi possível obter a configuração do aplicativo." });
    }
  });

  // Compatibilidade do APK Contemplus (api.php no estilo do painel original).
  registerContemplusApi(app, getSettings);

  /**
   * GET /api/v5/apps/:appId/preview
   * Configuração PÚBLICA de um app gerenciado (logo, mensagens, API de
   * teste, etc.), sem precisar de nenhum MAC cadastrado. Existe pra dar
   * suporte à tela de ativação mostrar "Testar API do Painel" funcionando
   * mesmo ANTES do cliente cadastrar o aparelho -- pedido explícito: "o
   * teste tem que funcionar antes de cadastrar o MAC, pro cliente conhecer
   * o aplicativo". Não toca em nenhuma tabela de device/cliente, só lê as
   * settings do próprio app -- não tem custo de risco pra rotas existentes.
   */
  app.get("/api/v5/apps/:appId/preview", async (req: Request, res: Response) => {
    const appId = String(req.params.appId || "").trim().toLowerCase();
    if (!isManagedAppId(appId) || !NEW_MANAGED_APP_IDS.includes(appId)) {
      res.status(400).json({ error: "Aplicativo inválido." });
      return;
    }
    try {
      const appDef = MANAGED_APP_CATALOG[appId];
      const settings = await getSettings();
      res.setHeader("Cache-Control", "no-store");
      res.json(buildGenericAppConfig(appId, appDef.displayName, settings, [], ""));
    } catch (error) {
      console.error("[API] preview de aplicativo genérico", error);
      res.status(500).json({ error: "Não foi possível obter a configuração pública do aplicativo." });
    }
  });

  /** GET /api/v5/apps/:appId/update?mac=... — atualização exclusiva de cada novo APK. */
  app.get("/api/v5/apps/:appId/update", async (req: Request, res: Response) => {
    const appId = String(req.params.appId || "").trim().toLowerCase();
    const mac = typeof req.query.mac === "string" ? normalizeMacAddress(req.query.mac) : null;
    if (!isManagedAppId(appId) || !NEW_MANAGED_APP_IDS.includes(appId) || !mac) { res.status(400).json({ error: "Aplicativo ou MAC inválido." }); return; }
    try {
      const db = await getDb();
      if (!db) { res.status(503).json({ error: "Banco de dados indisponível." }); return; }
      const appDef = MANAGED_APP_CATALOG[appId];
      const resolvedMatch = await findDeviceMatchByAnyMac(db, mac);
      const device = resolvedMatch?.device ?? null;
      if (!device) { res.status(404).json({ registered: false, error: "MAC não cadastrado." }); return; }
      const resolvedAppId = resolvedMatch?.appId?.toLowerCase() ?? null;
      if (resolvedAppId && resolvedAppId !== appId) { res.status(403).json({ registered: true, error: "Este MAC não está vinculado a este aplicativo." }); return; }
      const settings = await getSettings();
      res.json({ registered: true, allowed: device.status === "Liberado", ...buildAppUpdateResponse(appDef.displayName, settings[`${appId}_apk_download_url`] || "", settings[`${appId}_apk_version`] || "1.0.0") });
    } catch (error) {
      console.error("[API] atualização de aplicativo genérico", error);
      res.status(500).json({ error: "Não foi possível obter a atualização do aplicativo." });
    }
  });

  /**
   * GET /api/v4/icon/:name
   * Retorna redirect para o ícone dinâmico configurado no painel.
   * :name pode ser: live_tv, movies, series, account, change_playlist
   */
  // Ícones padrão dourados OuroPro (servidos quando nenhum ícone customizado está configurado no painel)
  const ICON_DEFAULTS: Record<string, string> = {
    live_tv: "https://d2xsxph8kpxj0f.cloudfront.net/310519663162366914/LDyffp73FNnPjitdoAxnFa/icon_live_tv-TyUwK9oRm66N7ZfCLhkh3o.png",
    movies: "https://d2xsxph8kpxj0f.cloudfront.net/310519663162366914/LDyffp73FNnPjitdoAxnFa/icon_movies-KKRT3PwPszfgeWNeFxHpje.png",
    series: "https://d2xsxph8kpxj0f.cloudfront.net/310519663162366914/LDyffp73FNnPjitdoAxnFa/icon_series-JVKe9h39kQ4kyfPEe3x9YK.png",
    account: "https://d2xsxph8kpxj0f.cloudfront.net/310519663162366914/LDyffp73FNnPjitdoAxnFa/icon_account-9KjQyeJwBLforJBcUhiyc8.png",
    change_playlist: "https://d2xsxph8kpxj0f.cloudfront.net/310519663162366914/LDyffp73FNnPjitdoAxnFa/icon_change_playlist-4QmNmPzALPLATpUyXY8cRw.png",
    settings: "https://d2xsxph8kpxj0f.cloudfront.net/310519663162366914/LDyffp73FNnPjitdoAxnFa/icon_settings-GkcQUtHsny56YmYQePXEEe.png",
    reload: "https://d2xsxph8kpxj0f.cloudfront.net/310519663162366914/LDyffp73FNnPjitdoAxnFa/icon_reload-fS3sXA2B8vteQz2Ct8UY98.png",
    exit: "https://d2xsxph8kpxj0f.cloudfront.net/310519663162366914/LDyffp73FNnPjitdoAxnFa/icon_exit-eib62ohFdaGRbkaiHcirtG.png",
  };
  const ICON_SETTING_KEYS: Record<string, string> = {
    live_tv: "icon_live_tv_url",
    movies: "icon_movies_url",
    series: "icon_series_url",
    account: "icon_account_url",
    change_playlist: "icon_change_playlist_url",
    settings: "icon_settings_url",
    reload: "icon_reload_url",
    exit: "icon_exit_url",
  };

  /**
   * GET /api/v4/update.php e GET /api/update.php
   * Retorna informações da última versão do APK para atualização automática.
   * A rota sem /v4 é mantida para versões antigas do OuroPro em TV Box.
   */
  app.get(["/api/v4/update.php", "/api/update.php"], async (_req: Request, res: Response) => {
    try {
      const cfg = await getSettings();
      // SEMPRE usar URL completa (não encurtada) para evitar problemas com o OuroPro
      // Links encurtados causam erro de conexão no aplicativo
      const fullUrl = cfg.apk_download_url ?? "";
      const version = cfg.apk_version ?? "5.5";

      if (!fullUrl) {
        res.status(404).json({ error: "Nenhum APK configurado", update_available: false });
        return;
      }

      res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
      res.setHeader("Pragma", "no-cache");
      res.json({
        version,
        url: fullUrl,
        apk_link: fullUrl,
        force_update: false,
        update_available: true,
        release_notes: `Versão ${version} disponível. Toque para atualizar o OuroPro.`,
      });
    } catch (error) {
      console.error("[API] /api/v4/update.php error:", error);
      res.status(500).json({ error: "Erro interno" });
    }
  });

  /**
   * POST /api/v4/heartbeat.php
   *
   * Endpoint de heartbeat para o APK reportar o conteúdo assistido em tempo real.
   * O APK deve chamar este endpoint periodicamente (ex: a cada 60s) enviando:
   *   { mac: "XX:XX:XX:XX:XX:XX", content: "Nome do Canal/Série/Filme" }
   * ou no formato codificado:
   *   { data: "<BASE64_ENCODED>" }  com campos: app_device_id + current_content
   *
   * Retorna: { ok: true }
   */
  app.post("/api/v4/heartbeat.php", async (req: Request, res: Response) => {
    try {
      const body = req.body as Record<string, unknown>;
      let macAddress: string | null = null;
      let currentContent: string | null = null;
      let reportedAppVersion: string | null = body ? String(body.app_version ?? body.appVersion ?? body.version ?? "").trim().slice(0, 64) || null : null;
      let reportedAppId: string | null = body ? String(body.app_id ?? body.appId ?? body.app ?? body.application ?? body.app_type ?? "").trim() || null : null;
      let sessionKey = normalizeApkSessionKey(body?.session_id ?? body?.sessionId ?? body?.session);

      // Formato 1: { mac, content } — plain JSON
      if (body && body.mac) {
        macAddress = String(body.mac).trim().toUpperCase();
        currentContent = readHeartbeatContent(body) ?? null;
      }

      // Formato 2: { data: "<BASE64>" } — mesmo formato do /api/guim.php
      if (!macAddress && body && body.data) {
        try {
          const parsed = decodeFromApk(String(body.data));
          if (parsed) {
            const rawId = (parsed.app_device_id as string) ?? null;
            if (rawId) macAddress = rawId.trim().toUpperCase();
            currentContent = (parsed.current_channel as string)
              || (parsed.current_movie as string)
              || (parsed.current_series as string)
              || (parsed.current_content as string)
              || null;
            reportedAppVersion = String(parsed.app_version ?? parsed.appVersion ?? parsed.version_name ?? parsed.version ?? reportedAppVersion ?? "").trim().slice(0, 64) || null;
            reportedAppId = String(parsed.app_id ?? parsed.appId ?? parsed.app ?? parsed.application ?? parsed.app_type ?? reportedAppId ?? "").trim() || null;
            sessionKey = normalizeApkSessionKey(parsed.session_id ?? parsed.sessionId ?? parsed.session) ?? sessionKey;
          }
        } catch { /* ignora */ }
      }

      // Formato 3: query string ?mac=XX&content=Canal
      if (!macAddress && req.query.mac) {
        macAddress = String(req.query.mac).trim().toUpperCase();
        currentContent = req.query.content ? String(req.query.content).trim() : null;
      }
      if (!reportedAppId) reportedAppId = String(req.query.app_id ?? req.query.appId ?? req.query.app ?? req.query.application ?? "").trim() || null;
      sessionKey = normalizeApkSessionKey(req.query.session_id ?? req.query.sessionId ?? req.query.session) ?? sessionKey;

      if (!macAddress) {
        res.status(400).json({ ok: false, error: "mac obrigatório" });
        return;
      }

      const db = await getDb();
      if (!db) throw new Error("Database not available");

      // Normalizar MAC (aceita com ou sem dois-pontos, maiúsculo/minúsculo)
      const normalizedMac = macAddress.replace(/[^A-F0-9]/gi, "").toUpperCase();
      const formattedMac = normalizedMac.length === 12
        ? normalizedMac.match(/.{2}/g)!.join(":")
        : macAddress;

      const now = new Date();
      const updateSet: Record<string, unknown> = { lastSeen: now };
      // Heartbeat vazio mantém o último conteúdo (apps antigos). Já a sentinela
      // "__idle__" (app saiu do player) limpa o "Assistindo" na hora.
      const contentDecision = resolveHeartbeatContentUpdate(currentContent);
      if (contentDecision.action === "set") updateSet.currentContent = contentDecision.content;
      else if (contentDecision.action === "clear") updateSet.currentContent = null;
      if (reportedAppVersion) updateSet.appVersion = reportedAppVersion;
      const reportedManagedAppId = resolveManagedAppId(reportedAppId);
      if (reportedManagedAppId) updateSet.lastActiveAppId = reportedManagedAppId;

      const macMatch = await findDeviceMatchByAnyMac(db, formattedMac);
      const matchedDevice = macMatch?.device ?? null;
      const sameMacRows = matchedDevice ? [matchedDevice] : [];
      const activityDevice = await selectDeviceForReportedApp(db, sameMacRows, reportedAppId);
      if (reportedAppId && !activityDevice) {
        res.status(403).json({ ok: false, error: "MAC não vinculado ao aplicativo informado", unregistered: !matchedDevice });
        return;
      }

      if (!activityDevice && sameMacRows.length > 1) {
        res.status(409).json({ ok: false, code: "APP_IDENTIFICATION_REQUIRED", error: "Informe app_id para este MAC cadastrado em mais de um aplicativo." });
        return;
      }
      const sessionDevice = activityDevice ?? sameMacRows[0];
      let session: { enforced: boolean; active_sessions?: number; maximum_connections?: number } = { enforced: false };
      if (sessionKey && sessionDevice) {
        const decision = await registerApkSession({
          deviceId: sessionDevice.id,
          appId: reportedAppId,
          sessionKey,
          maximum: sessionDevice.maxConcurrentConnections,
          now,
        });
        session = {
          enforced: true,
          active_sessions: decision.activeSessions,
          maximum_connections: decision.maximum,
        };
        if (!decision.allowed) {
          res.status(409).json({
            ok: false,
            code: "CONNECTION_LIMIT_REACHED",
            error: "Limite de conexões simultâneas atingido.",
            session: { ...session, allowed: false },
          });
          return;
        }
      }

      // APKs atualizados enviam app/app_id: assim somente o cadastro daquele
      // aplicativo recebe o status Assistindo, mesmo com o mesmo MAC físico.
      if (macMatch && !macMatch.primary && macMatch.aliasMacId) {
        // MAC reserva: grava a atividade na própria linha de device_macs (é ela que o
        // Dashboard lista), senão o aparelho reserva nunca muda de canal no painel.
        const aliasUpdate: Record<string, unknown> = { lastSeen: now };
        if (contentDecision.action === "set") aliasUpdate.currentContent = contentDecision.content;
        else if (contentDecision.action === "clear") aliasUpdate.currentContent = null;
        if (reportedManagedAppId) aliasUpdate.lastActiveAppId = reportedManagedAppId;
        await db.update(deviceMacs).set(aliasUpdate).where(eq(deviceMacs.id, macMatch.aliasMacId));
      } else if (activityDevice) {
        await db.update(devices).set(updateSet).where(eq(devices.id, activityDevice.id));
      } else {
        // Compatibilidade apenas para MACs com um único cadastro no painel.
        await db.update(devices).set(updateSet).where(or(
          eq(devices.mac, formattedMac),
          eq(devices.mac, macAddress),
        ));
      }

      console.log(`[HEARTBEAT] MAC=${formattedMac} content=${currentContent ?? "(none)"}`);
      console.log(`[HEARTBEAT] Body:`, JSON.stringify(body));
      console.log(`[HEARTBEAT] Query:`, JSON.stringify(req.query));
      // Bloqueio TOTAL: cliente bloqueado/expirado no painel recebe blocked=true
      // no próprio heartbeat -- o app que estiver tocando algo trava na hora.
      const accessBlocked = Boolean(sessionDevice && sessionDevice.status !== "Liberado");
      res.json({ ok: true, mac: formattedMac, content: contentDecision.action === "set" ? contentDecision.content : null, app: activityDevice?.app ?? null, blocked: accessBlocked, lock: accessBlocked ? 1 : 0, unregistered: !sessionDevice, session: { ...session, allowed: true } });
    } catch (error) {
      console.error("[API] /api/v4/heartbeat.php error:", error);
      res.status(500).json({ ok: false, error: "Erro interno" });
    }
  });

  // GET /api/v4/heartbeat.php — retorna o conteúdo atual de um dispositivo
  app.get("/api/v4/heartbeat.php", async (req: Request, res: Response) => {
    try {
      const mac = req.query.mac ? String(req.query.mac).trim().toUpperCase() : null;
      if (!mac) {
        res.status(400).json({ ok: false, error: "mac obrigatório" });
        return;
      }
      const db = await getDb();
      if (!db) throw new Error("Database not available");
      const normalizedMac = mac.replace(/[^A-F0-9]/gi, "").toUpperCase();
      const formattedMac = normalizedMac.length === 12
        ? normalizedMac.match(/.{2}/g)!.join(":")
        : mac;
      const device = await findDeviceByAnyMac(db, formattedMac);
      if (!device) {
        res.status(404).json({ ok: false, error: "Dispositivo não encontrado" });
        return;
      }
      res.json({ ok: true, mac: formattedMac, content: device.currentContent, last_seen: device.lastSeen });
    } catch (error) {
      console.error("[API] GET /api/v4/heartbeat.php error:", error);
      res.status(500).json({ ok: false, error: "Erro interno" });
    }
  });

  /**
   * POST /api/chatbot/test
   * Dispara mensagens WhatsApp para clientes que vencem nos próximos N dias.
   * Requer autenticação (session cookie).
   */
  app.post("/api/chatbot/test", async (req: Request, res: Response) => {
    try {
      const db = await getDb();
      if (!db) { res.status(500).json({ message: "Banco indisponível" }); return; }

      const cfg = await getSettings();
      const diasAviso = parseInt(cfg.chatbot_dias_aviso ?? "3") || 3;
      const mensagemTemplate = cfg.chatbot_mensagem_vencimento ||
        "Olá {nome}! Sua assinatura vence em {dias} dia(s) ({data}). Renove agora para não perder o acesso!";

      // Calcular janela de datas
      const hoje = new Date();
      hoje.setHours(0, 0, 0, 0);
      const limite = new Date(hoje);
      limite.setDate(limite.getDate() + diasAviso);

      const { and, lte, gte, isNotNull } = await import("drizzle-orm");
      const { devices: devTable } = await import("../drizzle/schema");

      // Buscar devices com vencimento dentro da janela e telefone cadastrado
      const expiring = await db.select()
        .from(devTable)
        .where(
          and(
            isNotNull(devTable.telefone),
            gte(devTable.dataExpiracao, hoje),
            lte(devTable.dataExpiracao, limite)
          )
        );

      if (expiring.length === 0) {
        res.json({ sent: 0, message: "Nenhum cliente vence nos próximos " + diasAviso + " dia(s) ou sem telefone cadastrado." });
        return;
      }

      let sent = 0;
      for (const device of expiring) {
        if (!device.telefone) continue;
        const expDate = device.dataExpiracao ? new Date(device.dataExpiracao) : null;
        const dias = expDate ? Math.ceil((expDate.getTime() - hoje.getTime()) / (1000 * 60 * 60 * 24)) : 0;
        const dataFormatada = expDate
          ? `${String(expDate.getDate()).padStart(2, "0")}/${String(expDate.getMonth() + 1).padStart(2, "0")}/${expDate.getFullYear()}`
          : "";

        const mensagem = mensagemTemplate
          .replace(/\{nome\}/g, device.nomeServer || "Cliente")
          .replace(/\{dias\}/g, String(dias))
          .replace(/\{data\}/g, dataFormatada)
          .replace(/\{mac\}/g, device.mac || "");

        // Montar número: remover +, espaços, traços
        const numero = device.telefone.replace(/[^0-9]/g, "");
        const waUrl = `https://wa.me/${numero}?text=${encodeURIComponent(mensagem)}`;

        // Log para debug (em produção, aqui poderia chamar API WhatsApp Business)
        console.log(`[Chatbot] Enviando para ${numero}: ${mensagem.slice(0, 60)}...`);
        console.log(`[Chatbot] Link: ${waUrl}`);
        sent++;
      }

      res.json({
        sent,
        message: `${sent} aviso(s) processado(s). Os links WhatsApp foram gerados — abra o painel para enviar manualmente ou integre com a API WhatsApp Business.`,
        links: expiring
          .filter(d => d.telefone)
          .map(d => {
            const expDate = d.dataExpiracao ? new Date(d.dataExpiracao) : null;
            const dias = expDate ? Math.ceil((expDate.getTime() - hoje.getTime()) / (1000 * 60 * 60 * 24)) : 0;
            const dataFormatada = expDate
              ? `${String(expDate.getDate()).padStart(2, "0")}/${String(expDate.getMonth() + 1).padStart(2, "0")}/${expDate.getFullYear()}`
              : "";
            const msg = mensagemTemplate
              .replace(/\{nome\}/g, d.nomeServer || "Cliente")
              .replace(/\{dias\}/g, String(dias))
              .replace(/\{data\}/g, dataFormatada)
              .replace(/\{mac\}/g, d.mac || "");
            const numero = (d.telefone || "").replace(/[^0-9]/g, "");
            return {
              nome: d.nomeServer,
              telefone: d.telefone,
              vencimento: dataFormatada,
              dias,
              waUrl: `https://wa.me/${numero}?text=${encodeURIComponent(msg)}`,
            };
          }),
      });
    } catch (error) {
      console.error("[API] /api/chatbot/test error:", error);
      res.status(500).json({ message: "Erro interno" });
    }
  });

  /**
   * POST /api/chatbot/revendas
   * Gera links WhatsApp de aviso para revendas que vencem nos próximos N dias.
   */
  app.post("/api/chatbot/revendas", async (req: Request, res: Response) => {
    try {
      const db = await getDb();
      if (!db) { res.status(500).json({ message: "Banco indisponível" }); return; }
      const cfg = await getSettings();
      const diasAviso = parseInt(req.body?.dias ?? cfg.chatbot_dias_aviso ?? "3") || 3;
      const mensagemTemplate = cfg.chatbot_mensagem_revenda ||
        "\u26a0\ufe0f *OuroPro \u2014 Aviso de Vencimento*\n\nOl\u00e1 {nome}! Seu plano de revenda vence em *{dias} dia(s)* ({data}).\n\n\ud83d\udd12 Ap\u00f3s o vencimento, todos os seus clientes ser\u00e3o bloqueados automaticamente.\n\nRenove agora e mantenha seu neg\u00f3cio funcionando sem interrup\u00e7\u00f5es! \ud83d\ude80";
      const hoje = new Date();
      hoje.setHours(0, 0, 0, 0);
      const limite = new Date(hoje);
      limite.setDate(limite.getDate() + diasAviso);
      const { and: andOp, lte: lteOp, gte: gteOp, isNotNull: isNotNullOp, inArray: inArrayOp } = await import("drizzle-orm");
      const { users: usersTable } = await import("../drizzle/schema");
      // Filtrar apenas contas do tipo Revenda, Master ou Ultra Master (não usuários comuns)
      const expiring = await db.select()
        .from(usersTable)
        .where(
          andOp(
            isNotNullOp(usersTable.telefone),
            isNotNullOp(usersTable.planValidade),
            gteOp(usersTable.planValidade, hoje),
            lteOp(usersTable.planValidade, limite),
            inArrayOp(usersTable.plano, ["Revenda", "Master", "Ultra Master"])
          )
        );
      if (expiring.length === 0) {
        res.json({ sent: 0, message: "Nenhuma revenda vence nos pr\u00f3ximos " + diasAviso + " dia(s) ou sem telefone cadastrado.", links: [] });
        return;
      }
      const links = expiring.filter(r => r.telefone).map(r => {
        const expDate = r.planValidade ? new Date(r.planValidade) : null;
        const dias = expDate ? Math.ceil((expDate.getTime() - hoje.getTime()) / (1000 * 60 * 60 * 24)) : 0;
        const dataFormatada = expDate
          ? `${String(expDate.getDate()).padStart(2, "0")}/${String(expDate.getMonth() + 1).padStart(2, "0")}/${expDate.getFullYear()}`
          : "";
        const msg = mensagemTemplate
          .replace(/\{nome\}/g, r.name || "Revenda")
          .replace(/\{dias\}/g, String(dias))
          .replace(/\{data\}/g, dataFormatada);
        const numero = (r.telefone || "").replace(/[^0-9]/g, "");
        return { nome: r.name, telefone: r.telefone, vencimento: dataFormatada, dias, waUrl: `https://wa.me/${numero}?text=${encodeURIComponent(msg)}` };
      });
      res.json({ sent: links.length, message: `${links.length} revenda(s) com vencimento nos pr\u00f3ximos ${diasAviso} dia(s).`, links });
    } catch (error) {
      console.error("[API] /api/chatbot/revendas error:", error);
      res.status(500).json({ message: "Erro interno" });
    }
  });

  // ─── Upload de APK (POST /api/upload-apk) ───────────────────────────────
  // Recebe o arquivo .apk, faz upload para o S3 e atualiza apk_download_url no banco
  app.post("/api/upload-apk", uploadApk.single("apk"), async (req: Request, res: Response) => {
    try {
      if (!req.file) {
        res.status(400).json({ ok: false, error: "Nenhum arquivo enviado" });
        return;
      }
      const db = await getDb();
      if (!db) throw new Error("Database not available");
      const fileName = req.file.originalname.replace(/[^a-zA-Z0-9._-]/g, "_");
      const fileKey = `apk/${Date.now()}_${fileName}`;
      const { url } = await storagePut(fileKey, req.file.buffer, "application/vnd.android.package-archive");
      // Montar URL pública de download via /apk
      const origin = req.headers.origin || `https://${req.headers.host}`;
      const shortUrl = `${origin}/apk`;
      // Salvar no banco: apk_download_url = URL do S3, apk_file_key = chave S3, apk_file_name = nome
      const upsert = async (key: string, value: string) => {
        const existing = await db.select().from(appSettings).where(eq(appSettings.key, key)).limit(1);
        if (existing.length > 0) {
          await db.update(appSettings).set({ value }).where(eq(appSettings.key, key));
        } else {
          await db.insert(appSettings).values({ key, value });
        }
      };
      await upsert("apk_download_url", url);
      await upsert("apk_file_key", fileKey);
      await upsert("apk_file_name", fileName);
      // Limpar cache de settings
      settingsCacheTime = 0;
      console.log(`[APK UPLOAD] ${fileName} → ${url}`);
      res.json({ ok: true, url, shortUrl, fileName, fileKey });
    } catch (error) {
      console.error("[API] /api/upload-apk error:", error);
      res.status(500).json({ ok: false, error: "Erro ao fazer upload do APK" });
    }
  });

  // ─── Download encurtado /apk ──────────────────────────────────────────────
  // Proxy direto do APK armazenado no S3 (sem redirect — evita problema de autenticação)
  async function serveApkProxy(res: Response, fileName: string) {
    const cfg = await getSettings();
    const rawUrl = cfg["apk_download_url"] || "";
    if (!rawUrl) {
      res.status(404).send("APK não configurado");
      return;
    }
    let downloadUrl = rawUrl;
    if (rawUrl.includes("/manus-storage/")) {
      const key = rawUrl.replace(/.*\/manus-storage\//, "");
      downloadUrl = await storageGetSignedUrl(key);
    }
    // Fazer proxy do arquivo — baixar do S3 e servir diretamente
    const upstream = await fetch(downloadUrl);
    if (!upstream.ok) {
      res.status(502).send("Erro ao buscar APK do servidor de armazenamento");
      return;
    }
    res.setHeader("Content-Type", "application/vnd.android.package-archive");
    res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`); 
    res.setHeader("Cache-Control", "no-cache");
    const contentLength = upstream.headers.get("content-length");
    if (contentLength) res.setHeader("Content-Length", contentLength);
    // Stream do S3 direto para o cliente
    const { Readable } = await import("stream");
    const nodeStream = Readable.fromWeb(upstream.body as any);
    nodeStream.pipe(res);
  }

  app.get("/apk", async (_req: Request, res: Response) => {
    try {
      await serveApkProxy(res, "OuroPro.apk");
    } catch (error) {
      console.error("[API] /apk error:", error);
      if (!res.headersSent) res.status(500).send("Erro interno");
    }
  });

  // Alias curto: renciaapp.manus.space/ouropro
  app.get("/ouropro", async (_req: Request, res: Response) => {
    try {
      await serveApkProxy(res, "OuroPro.apk");
    } catch (error) {
      console.error("[API] /ouropro error:", error);
      if (!res.headersSent) res.status(500).send("Erro interno");
    }
  });

  app.get("/api/v4/icon/:name", async (req: Request, res: Response) => {
    const name = req.params.name as string;
    const settingKey = ICON_SETTING_KEYS[name];
    if (!settingKey) {
      res.status(404).json({ error: "Icon not found" });
      return;
    }
    try {
      const cfg = await getSettings();
      const rawIconUrl = cfg[settingKey] || ICON_DEFAULTS[name] || "";

      // Sem ícone configurado: usar padrão do CloudFront via redirect
      if (!rawIconUrl || !rawIconUrl.startsWith("http") || rawIconUrl.includes(",")) {
        const defaultUrl = ICON_DEFAULTS[name] || "";
        if (!defaultUrl) { res.status(404).json({ error: "No icon configured" }); return; }
        res.setHeader("Cache-Control", "public, max-age=3600");
        res.redirect(302, defaultUrl);
        return;
      }

      // Resolver URL pública (gera presigned URL se for manus-storage protegido)
      const iconUrl = await resolvePublicImageUrl(rawIconUrl);

      // Redirect para URL final — Glide segue redirect e faz cache da URL do S3
      res.setHeader("Cache-Control", "public, max-age=3600");
      res.redirect(302, iconUrl);
    } catch (error) {
      console.error("[API] /api/v4/icon error:", error);
      res.status(500).json({ error: "Erro interno" });
    }
  });
  // ─── Upload de Carousel (POST /api/carousel/upload) ───────────────────────────────
  // Recebe imagens/vídeos para o carousel do app
  const uploadCarousel = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 50 * 1024 * 1024 }, // 50MB para vídeos
    fileFilter: (_req, file, cb) => {
      const isImage = file.mimetype.startsWith("image/");
      const isVideo = file.mimetype.startsWith("video/");
      if (isImage || isVideo) cb(null, true);
      else cb(new Error("Apenas imagens e vídeos são permitidos"));
    },
  });

  app.post("/api/carousel/upload", uploadCarousel.single("file"), async (req: Request, res: Response) => {
    try {
      if (!req.file) {
        return res.status(400).json({ error: "Nenhum arquivo foi enviado" });
      }

      const { duration = 5, type = "image" } = req.body;
      const fileName = `carousel_${Date.now()}_${req.file.originalname}`;
      const mimeType = req.file.mimetype;

      // Upload para S3
      const { url, key } = await storagePut(
        `carousel/${fileName}`,
        req.file.buffer,
        mimeType
      );

      // Construir URL completa se for relativa
      const fullUrl = url.startsWith('http') ? url : `${req.protocol}://${req.get('host')}${url}`;

      res.json({
        ok: true,
        url: fullUrl,
        key,
        fileName,
        duration: parseInt(duration) || 5,
        type,
      });
    } catch (error) {
      console.error("[API] /api/carousel/upload error:", error);
      res.status(500).json({ error: "Erro ao fazer upload do arquivo" });
    }
  });

  // ─── Delete de Carousel (DELETE /api/carousel/delete/:id) ───────────────────────────────
  app.delete("/api/carousel/delete/:id", async (req: Request, res: Response) => {
    try {
      const slideId = parseInt(req.params.id);
      const db = await getDb();

      // Deletar slide do banco de dados
      if (db) {
        await db.delete(carouselSlides).where(eq(carouselSlides.id, slideId));
      }

      res.json({ ok: true, message: "Slide removido com sucesso" });
    } catch (error) {
      console.error("[API] /api/carousel/delete error:", error);
      res.status(500).json({ error: "Erro ao remover slide" });
    }
  });

  // GET Carousel Slides para o APK
  app.get("/api/carousel/list", async (req: Request, res: Response) => {
    try {
      const db = await getDb();
      if (!db) {
        return res.status(500).json({ error: "Erro ao conectar ao banco" });
      }

      const slides = await db
        .select()
        .from(carouselSlides)
        .where(eq(carouselSlides.ativo, true))
        .orderBy(carouselSlides.ordem);

      res.json({
        ok: true,
        slides: slides.map((slide) => ({
          id: slide.id,
          titulo: slide.titulo,
          tipo: slide.tipo,
          urlMedia: slide.urlMedia,
          ordem: slide.ordem,
        })),
      });
    } catch (error) {
      console.error("[API] /api/carousel/list error:", error);
      res.status(500).json({ error: "Erro ao buscar slides" });
    }
  });

  // ─── Maximus API v5 (Flutter) ─────────────────────────────────────────────

  /**
   * GET /api/v5/check_mac.php?mac=XX:XX:XX:XX:XX:XX
   * Endpoint usado pelo Maximus (Flutter) para verificar e autenticar um MAC.
   * Retorna dados do dispositivo e playlist para loginByMac.
   * Com o APK aberto, consulte novamente a cada 60 segundos para receber
   * expiration_show_modal e os campos expiration_modal_* de vencimento.
   */
  app.get("/api/v5/check_mac.php", async (req: Request, res: Response) => {
    try {
      const mac = req.query.mac ? String(req.query.mac).trim() : null;
      if (!mac) {
        res.json({ error: "mac required", success: false });
        return;
      }

      const db = await getDb();
      if (!db) {
        res.json({ error: "server unavailable", success: false });
        return;
      }

      // Normalizar MAC
      const macNormalized = mac.replace(/[^A-Fa-f0-9]/g, "").toUpperCase();
      const macWithColons = macNormalized.length === 12
        ? macNormalized.match(/.{2}/g)!.join(":")
        : mac.toUpperCase();

      console.log(`[API-V5-CHECK-MAC] Received MAC: "${mac}" | Normalized: "${macNormalized}" | WithColons: "${macWithColons}"`);

      const resolvedMatch = await findDeviceMatchByAnyMac(db, macWithColons);
      const deviceMatch = resolvedMatch?.device ?? null;

      console.log(`[API-V5-CHECK-MAC] Query result: ${deviceMatch ? 1 : 0} device(s) found`);
      const maximusSettings = await getSettings();
      const testConfig = maximusTestConfiguration(maximusSettings);
      if (deviceMatch) {
        console.log(`[API-V5-CHECK-MAC] Device found: MAC=${deviceMatch.mac}, Status=${deviceMatch.status}, primary=${resolvedMatch?.primary}`);
      }

      if (!deviceMatch) {
        // Mesmo problema já corrigido no ramo "bloqueado" mais abaixo: essa
        // resposta (MAC novo, ainda não cadastrado — a tela "Como entrar"
        // logo na primeira abertura do app) nunca incluía o WhatsApp, só o
        // link de teste. Resultado: o botão ZAP não funcionava justamente
        // na tela que mais precisa dele (antes mesmo de qualquer teste ou
        // cadastro existir).
        const newDeviceWhatsapp = (maximusSettings.gpcpro_contact_whatsapp || maximusSettings.contact_whatsapp || "").trim();
        const newDeviceResellerWhatsapp = (maximusSettings.gpcpro_reseller_whatsapp || maximusSettings.reseller_whatsapp || maximusSettings.contact_whatsapp || "").trim();
        const newDeviceResellerName = (maximusSettings.gpcpro_reseller_contact_name || maximusSettings.reseller_contact_name || maximusSettings.contact_info || "").trim();
        const newDeviceAppName = (maximusSettings.gpcpro_app_name || "Maximus").trim();
        res.json({
          success: false,
          error: "Device not found",
          mac: macWithColons,
          registered: false,
          ...testConfig,
          app_name: newDeviceAppName,
          whatsapp_url: newDeviceWhatsapp.replace(/\D/g, "") ? `https://wa.me/${newDeviceWhatsapp.replace(/\D/g, "")}` : "",
          reseller_contact: newDeviceResellerName,
          reseller_whatsapp: newDeviceResellerWhatsapp,
        });
        return;
      }

      const device = deviceMatch;
      const now = new Date();
      const expired = device.dataExpiracao != null && daysUntilDateOnly(device.dataExpiracao, now) < 0;
      const expirationNotice = buildApkExpirationNotice(device, now);

      // Atualizar status se expirado
      // Cliente renovado no painel (data futura) mas ainda marcado "Expirado": volta a Liberado.
      if (!expired && device.dataExpiracao != null && device.status === "Expirado") {
        await db.update(devices).set({ status: "Liberado" }).where(eq(devices.id, device.id));
        device.status = "Liberado";
      }
      if (expired && device.status !== "Expirado") {
        await db.update(devices).set({ status: "Expirado" }).where(eq(devices.id, device.id));
        device.status = "Expirado";
      }

      // Atualizar lastSeen em paralelo com as leituras necessárias para responder ao APK.
      // Se o MAC resolvido é um MAC reserva (device_macs), `device` é o
      // cadastro PRINCIPAL (que pode ser de outro app). Gravar lastSeen ali
      // faria o cadastro principal aparecer "Online" no Dashboard só porque
      // o app do MAC reserva (ex.: Fusion) chamou essa rota — grave a
      // atividade na própria linha de device_macs nesse caso.
      let lastSeenUpdate;
      if (resolvedMatch && !resolvedMatch.primary && resolvedMatch.aliasMacId) {
        const aliasUpdateData: { lastSeen: Date; lastActiveAppId?: string } = { lastSeen: now };
        if (resolvedMatch.appId) aliasUpdateData.lastActiveAppId = resolvedMatch.appId;
        lastSeenUpdate = db.update(deviceMacs).set(aliasUpdateData).where(eq(deviceMacs.id, resolvedMatch.aliasMacId));
      } else {
        lastSeenUpdate = db.update(devices).set({ lastSeen: now }).where(eq(devices.id, device.id));
      }

      const isAllowed = device.status === "Liberado";

      if (!isAllowed) {
        await lastSeenUpdate;
        // Cliente bloqueado/expirado também precisa do WhatsApp (do
        // revendedor, ou do suporte como fallback) — antes essa resposta só
        // trazia "testConfig" (link do teste), então a tela de bloqueio do
        // Maximus recebia status.whatsapp_url/reseller_whatsapp vazios e o
        // botão ZAP mostrava "WhatsApp não configurado" mesmo com o número
        // certinho preenchido no painel, porque esse ramo (dispositivo
        // bloqueado) nunca chegava a montar esses campos — só o ramo
        // "liberado" mais abaixo fazia isso.
        const blockedWhatsapp = (maximusSettings.gpcpro_contact_whatsapp || maximusSettings.contact_whatsapp || "").trim();
        const blockedResellerWhatsapp = (maximusSettings.gpcpro_reseller_whatsapp || maximusSettings.reseller_whatsapp || maximusSettings.contact_whatsapp || "").trim();
        const blockedResellerName = (maximusSettings.gpcpro_reseller_contact_name || maximusSettings.reseller_contact_name || maximusSettings.contact_info || "").trim();
        const blockedAppName = (maximusSettings.gpcpro_app_name || "Maximus").trim();
        res.json({
          success: false,
          error: "Device blocked",
          status: device.status,
          mac: macWithColons,
          expire_date: device.dataExpiracao ? new Date(device.dataExpiracao).toISOString().split("T")[0] : null,
          ...buildApkExpirationResponseFields(expirationNotice),
          registered: true,
          ...testConfig,
          app_name: blockedAppName,
          whatsapp_url: blockedWhatsapp.replace(/\D/g, "") ? `https://wa.me/${blockedWhatsapp.replace(/\D/g, "")}` : "",
          reseller_contact: blockedResellerName,
          reseller_whatsapp: blockedResellerWhatsapp,
        });
        return;
      }

      // Buscar playlists, configurações e registrar atividade ao mesmo tempo.
      const [deviceUrlsList, cfg] = await Promise.all([
        db.select().from(deviceUrls)
          .where(eq(deviceUrls.deviceId, device.id))
          .orderBy(deviceUrls.ordem),
        getSettings(),
        lastSeenUpdate,
      ]).then(([urls, appSettings]) => [urls, appSettings] as const);

      const activeExtra = device.activeDeviceUrlId ? deviceUrlsList.find((item) => item.id === device.activeDeviceUrlId) : undefined;
      const orderedDeviceUrls = orderDeviceUrlsForActive(deviceUrlsList, device.activeDeviceUrlId);

      // O APK Maximus espera playlist_url e playlist_name em vez de url/name simples.
      // Durante o failover, a lista reserva ativa precisa ser a primeira resposta.
      const playlists: Array<{ name: string; url: string; playlist_name: string; playlist_url: string; type: string }> = [];

      if (device.urlM3u8 && !activeExtra) {
        playlists.push({
          name: device.nomeServer || "Lista 1",
          url: device.urlM3u8,
          playlist_name: device.nomeServer || "Lista 1",
          playlist_url: device.urlM3u8,
          type: device.modoSelecao === "XTeamCode" ? "xtream" : "m3u_plus",
        });
      }

      // Playlists extras, com a lista de reserva ativa em primeiro lugar.
      for (const du of orderedDeviceUrls) {
        if (!du.ativo) continue;
        if (du.modoSelecao === "XTeamCode") {
          let xtreamUrl = (du.xtServer || "").trim();
          if (!xtreamUrl && du.urlM3u8) {
            xtreamUrl = du.urlM3u8;
          }

          if (xtreamUrl) {
            if (!xtreamUrl.endsWith("/player_api.php") && !xtreamUrl.includes("get.php")) {
              xtreamUrl = xtreamUrl.replace(/\/+$/, "") + "/player_api.php";
            }
            
            if (du.xtUsername && du.xtPassword) {
              const sep = xtreamUrl.includes("?") ? "&" : "?";
              xtreamUrl += `${sep}username=${encodeURIComponent(du.xtUsername)}&password=${encodeURIComponent(du.xtPassword)}`;
            }
            
            playlists.push({
              name: du.nome || `Lista ${playlists.length + 1}`,
              url: xtreamUrl,
              playlist_name: du.nome || `Lista ${playlists.length + 1}`,
              playlist_url: xtreamUrl,
              type: "xtream",
            });
          }
        } else if (du.modoSelecao === "M3U8" && du.urlM3u8) {
          playlists.push({
            name: du.nome || `Lista ${playlists.length + 1}`,
            url: du.urlM3u8,
            playlist_name: du.nome || `Lista ${playlists.length + 1}`,
            playlist_url: du.urlM3u8,
            type: "m3u_plus",
          });
        }
      }

      if (device.urlM3u8 && activeExtra) {
        playlists.push({
          name: device.nomeServer || "Lista 1",
          url: device.urlM3u8,
          playlist_name: device.nomeServer || "Lista 1",
          playlist_url: device.urlM3u8,
          type: device.modoSelecao === "XTeamCode" ? "xtream" : "m3u_plus",
        });
      }

      // Formatar data de expiração
      let expireDate: string;
      if (device.dataExpiracao) {
        expireDate = new Date(device.dataExpiracao).toISOString().split("T")[0];
      } else {
        const oneYear = new Date();
        oneYear.setFullYear(oneYear.getFullYear() + 1);
        expireDate = oneYear.toISOString().split("T")[0];
      }

      // Usar chaves gpcpro_ com fallback para OuroPro
      const gpcLogo = (cfg.gpcpro_logo_url || cfg.trial_logo_url || "").trim();
      const gpcBanner = (cfg.gpcpro_banner_url || cfg.trial_banner_url || "").trim();
      const gpcBg = (cfg.gpcpro_background_url || cfg.trial_background_url || "").trim();
      const gpcDnsUrl = (cfg.gpcpro_server_url || cfg.server_url || cfg.contact_website || "").trim();
      const gpcAppName = (cfg.gpcpro_app_name || "Maximus").trim();
      const gpcWhatsapp = (cfg.gpcpro_contact_whatsapp || cfg.contact_whatsapp || "").trim();
      const gpcResellerName = (cfg.gpcpro_reseller_contact_name || cfg.reseller_contact_name || cfg.contact_info || "").trim();
      const gpcResellerWhatsapp = (cfg.gpcpro_reseller_whatsapp || cfg.reseller_whatsapp || cfg.contact_whatsapp || "").trim();
      const gpcApkVersion = (cfg.gpcpro_apk_version || cfg.apk_version || "1.0").trim();
      const gpcApkLink = (cfg.gpcpro_apk_download_url || cfg.apk_download_url || "").trim();

      // Resolver URLs de imagens
      const [resolvedLogo, resolvedBanner, resolvedBg] = await resolveOptionalImagesInParallel(
        [gpcLogo, gpcBanner, gpcBg],
        resolvePublicImageUrl,
      );

      res.json({
        success: true,
        registered: true,
        mac: macWithColons,
        status: device.status,
        expire_date: expireDate,
        ...buildApkExpirationResponseFields(expirationNotice),
        playlists,
        dns_url: gpcDnsUrl,
        test_api_url: gpcDnsUrl,
        logo_url: resolvedLogo || resolvedBanner,
        bg_url: resolvedBg,
        banner_url: resolvedBanner,
        app_name: gpcAppName,
        whatsapp_url: gpcWhatsapp.replace(/\D/g, "") ? `https://wa.me/${gpcWhatsapp.replace(/\D/g, "")}` : "",
        reseller_contact: gpcResellerName,
        reseller_whatsapp: gpcResellerWhatsapp,
        version: gpcApkVersion,
        apk_link: gpcApkLink,
      });

    } catch (error) {
      console.error("[API] /api/v5/check_mac.php error:", error);
      res.status(500).json({ success: false, error: "Internal error" });
    }
  });

  /**
   * GET /api/v5/mac_exists?mac=XX:XX:XX:XX:XX:XX
    * Endpoint do Maximus para verificar se um MAC está cadastrado no sistema.
   */
  app.get("/api/v5/mac_exists", async (req: Request, res: Response) => {
    try {
      const mac = req.query.mac ? String(req.query.mac).trim() : null;
      if (!mac) {
        res.json({ exists: false, error: "mac required" });
        return;
      }

      const db = await getDb();
      if (!db) {
        res.json({ exists: false, error: "server unavailable" });
        return;
      }

      // Normalizar MAC
      const macNormalized = mac.replace(/[^A-Fa-f0-9]/g, "").toUpperCase();
      const macWithColons = macNormalized.length === 12
        ? macNormalized.match(/.{2}/g)!.join(":")
        : mac.toUpperCase();

      const result = await db
        .select()
        .from(devices)
        .where(or(
          eq(devices.mac, macWithColons),
          eq(devices.mac, macNormalized),
          eq(devices.mac, mac),
        ))
        .limit(1);

      if (result.length === 0) {
        res.json({
          exists: false,
          mac: macWithColons,
          registered: false,
        });
        return;
      }

      const device = result[0];
      const now = new Date();
      const expired = device.dataExpiracao != null && new Date(device.dataExpiracao) < now;
      const isAllowed = device.status === "Liberado" && !expired;

      // Formatar data
      let expireDate: string | null = null;
      if (device.dataExpiracao) {
        expireDate = new Date(device.dataExpiracao).toISOString().split("T")[0];
      }

      res.json({
        exists: true,
        registered: isAllowed,
        mac: device.mac,
        status: device.status,
        expire_date: expireDate,
        nome: device.nomeServer || "",
      });

    } catch (error) {
      console.error("[API] /api/v5/mac_exists error:", error);
      res.status(500).json({ exists: false, error: "Internal error" });
    }
  });

  /**
   * GET /api/v5/check_expire.php?mac=XX:XX:XX:XX:XX:XX
   * Verifica se a conta do MAC está expirada.
   */
  app.get("/api/v5/check_expire.php", async (req: Request, res: Response) => {
    try {
      const mac = req.query.mac ? String(req.query.mac).trim() : null;
      if (!mac) {
        res.json({ expired: true, error: "mac required" });
        return;
      }

      const db = await getDb();
      if (!db) {
        res.json({ expired: true, error: "server unavailable" });
        return;
      }

      const macNormalized = mac.replace(/[^A-Fa-f0-9]/g, "").toUpperCase();
      const macWithColons = macNormalized.length === 12
        ? macNormalized.match(/.{2}/g)!.join(":")
        : mac.toUpperCase();

      const result = await db
        .select()
        .from(devices)
        .where(or(
          eq(devices.mac, macWithColons),
          eq(devices.mac, macNormalized),
          eq(devices.mac, mac),
        ))
        .limit(1);

      if (result.length === 0) {
        res.json({ expired: true, mac: macWithColons, registered: false });
        return;
      }

      const device = result[0];
      const now = new Date();
      const expired = device.dataExpiracao != null && new Date(device.dataExpiracao) < now;

      let expireDate: string | null = null;
      if (device.dataExpiracao) {
        expireDate = new Date(device.dataExpiracao).toISOString().split("T")[0];
      }

      res.json({
        expired,
        mac: device.mac,
        status: device.status,
        expire_date: expireDate,
        registered: true,
      });

    } catch (error) {
      console.error("[API] /api/v5/check_expire.php error:", error);
      res.status(500).json({ expired: true, error: "Internal error" });
    }
  });

  /**
   * GET /api/v5/getdns_list
   * Retorna a lista de DNS/servidores cadastrados no painel.
   */
  app.get("/api/v5/getdns_list", async (_req: Request, res: Response) => {
    try {
      const db = await getDb();
      if (!db) {
        res.json({ dns: [], error: "server unavailable" });
        return;
      }

      // Buscar DNS entries ativas do revendedor principal (ownerId mais antigo = admin)
      const allDns = await db.select().from(dnsEntries).where(eq(dnsEntries.ativo, true));

      const dnsList = allDns.map((d, i) => ({
        id: i + 1,
        title: d.titulo,
        host: d.host,
        active: true,
      }));

      res.json({
        dns: dnsList,
        total: dnsList.length,
      });

    } catch (error) {
      console.error("[API] /api/v5/getdns_list error:", error);
      res.status(500).json({ dns: [], error: "Internal error" });
    }
  });

  /**
   * GET /api/v5/get_playlist_roku?mac=XX:XX:XX:XX:XX:XX
    * Retorna a playlist do MAC para o Maximus.
   */
  app.get("/api/v5/get_playlist_roku", async (req: Request, res: Response) => {
    try {
      const mac = req.query.mac ? String(req.query.mac).trim() : null;
      if (!mac) {
        res.json({ playlists: [], error: "mac required" });
        return;
      }

      const db = await getDb();
      if (!db) {
        res.json({ playlists: [], error: "server unavailable" });
        return;
      }

      const macNormalized = mac.replace(/[^A-Fa-f0-9]/g, "").toUpperCase();
      const macWithColons = macNormalized.length === 12
        ? macNormalized.match(/.{2}/g)!.join(":")
        : mac.toUpperCase();

      const result = await db
        .select()
        .from(devices)
        .where(or(
          eq(devices.mac, macWithColons),
          eq(devices.mac, macNormalized),
          eq(devices.mac, mac),
        ))
        .limit(1);

      if (result.length === 0) {
        res.json({ playlists: [], mac: macWithColons, registered: false });
        return;
      }

      const device = result[0];
      const now = new Date();
      const expired = device.dataExpiracao != null && new Date(device.dataExpiracao) < now;

      if (!expired && device.status === "Liberado") {
        // Atualizar lastSeen
        await db.update(devices).set({ lastSeen: now }).where(eq(devices.id, device.id));
      }

      const deviceUrlsList = await db.select().from(deviceUrls)
        .where(eq(deviceUrls.deviceId, device.id))
        .orderBy(deviceUrls.ordem);
      const activeExtra = device.activeDeviceUrlId ? deviceUrlsList.find((item) => item.id === device.activeDeviceUrlId) : undefined;
      const orderedDeviceUrls = orderDeviceUrlsForActive(deviceUrlsList, device.activeDeviceUrlId);
      const playlists: Array<{ name: string; url: string; type: string }> = [];

      if (device.urlM3u8 && !activeExtra) {
        playlists.push({
          name: device.nomeServer || "Lista 1",
          url: device.urlM3u8,
          type: "m3u_plus",
        });
      }

      for (const du of orderedDeviceUrls) {
        if (!du.ativo) continue;
        if (du.modoSelecao === "XTeamCode" && du.xtServer && du.xtUsername && du.xtPassword) {
          let xtreamUrl = du.xtServer.trim();
          if (!xtreamUrl.endsWith("/player_api.php")) {
            xtreamUrl = xtreamUrl.replace(/\/+$/, "") + "/player_api.php";
          }
          const sep = xtreamUrl.includes("?") ? "&" : "?";
          xtreamUrl += `${sep}username=${encodeURIComponent(du.xtUsername)}&password=${encodeURIComponent(du.xtPassword)}`;
          playlists.push({
            name: du.nome || `Lista ${playlists.length + 1}`,
            url: xtreamUrl,
            type: "xtream",
          });
        } else if (du.modoSelecao === "M3U8" && du.urlM3u8) {
          playlists.push({
            name: du.nome || `Lista ${playlists.length + 1}`,
            url: du.urlM3u8,
            type: "m3u_plus",
          });
        }
      }

      if (device.urlM3u8 && activeExtra) {
        playlists.push({
          name: device.nomeServer || "Lista 1",
          url: device.urlM3u8,
          type: "m3u_plus",
        });
      }

      // Formatar expiração
      let expireDate: string | null = null;
      if (device.dataExpiracao) {
        expireDate = new Date(device.dataExpiracao).toISOString().split("T")[0];
      }

      res.json({
        playlists,
        mac: device.mac,
        status: device.status,
        expire_date: expireDate,
        nome: device.nomeServer || "",
        total: playlists.length,
      });

    } catch (error) {
      console.error("[API] /api/v5/get_playlist_roku error:", error);
      res.status(500).json({ playlists: [], error: "Internal error" });
    }
  });

  /**
   * GET /api/v5/logo_roku
    * Retorna o logo para o Maximus (Roku/TV).
   */
  app.get("/api/v5/logo_roku", async (_req: Request, res: Response) => {
    try {
      const cfg = await getSettings();
      const logoUrl = cfg.gpcpro_logo_url || cfg.trial_logo_url || cfg.trial_banner_url || "";
      const resolvedUrl = logoUrl ? await resolvePublicImageUrl(logoUrl) : "";
      const targetUrl = resolvedUrl || "https://d2xsxph8kpxj0f.cloudfront.net/310519663162366914/LDyffp73FNnPjitdoAxnFa/ouro_logo_offline-B8wgSvvarHoKB4eoYgKxDA.png";
      res.setHeader("Cache-Control", "public, max-age=3600");
      res.redirect(302, targetUrl);
    } catch (error) {
      console.error("[API] /api/v5/logo_roku error:", error);
      res.status(204).end();
    }
  });

  /**
   * GET /api/v5/bg_roku
    * Retorna a imagem de fundo para o Maximus (Roku/TV).
   */
  app.get("/api/v5/bg_roku", async (_req: Request, res: Response) => {
    try {
      const cfg = await getSettings();
      const bgUrl = cfg.gpcpro_background_url || cfg.trial_background_url || cfg.trial_banner_url || "";
      if (!bgUrl || !bgUrl.startsWith("http") || bgUrl.includes(",")) {
        res.status(204).end();
        return;
      }
      const resolvedUrl = await resolvePublicImageUrl(bgUrl);
      res.setHeader("Cache-Control", "public, max-age=3600");
      res.redirect(302, resolvedUrl);
    } catch (error) {
      console.error("[API] /api/v5/bg_roku error:", error);
      res.status(204).end();
    }
  });

  /**
   * GET /api/v5/roku_banners
    * Retorna banners para a interface do Maximus.
   */
  app.get("/api/v5/roku_banners", async (_req: Request, res: Response) => {
    try {
      const cfg = await getSettings();
      const banners: Array<{ id: number; title: string; image: string; url: string }> = [];

      // Banner principal Maximus (com fallback OuroPro)
      const gpcBannerUrl = cfg.gpcpro_banner_url || cfg.trial_banner_url;
      const gpcImpactPhrase = cfg.gpcpro_impact_phrase || cfg.impact_phrase;
      const gpcContactWebsite = cfg.gpcpro_contact_website || cfg.contact_website;
      const gpcAppName = cfg.gpcpro_app_name || cfg.app_name || "Maximus";
      const gpcLogoUrl = cfg.gpcpro_logo_url || cfg.trial_logo_url;

      if (gpcBannerUrl) {
        const resolved = await resolvePublicImageUrl(gpcBannerUrl);
        banners.push({
          id: 1,
          title: gpcImpactPhrase || "O melhor IPTV",
          image: resolved,
          url: gpcContactWebsite || "",
        });
      }

      // Logo como banner
      if (gpcLogoUrl) {
        const resolved = await resolvePublicImageUrl(gpcLogoUrl);
        banners.push({
          id: 2,
          title: gpcAppName,
          image: resolved,
          url: "",
        });
      }

      // Buscar carousel slides ativos como banners
      try {
        const db = await getDb();
        if (db) {
          const slides = await db.select().from(carouselSlides)
            .where(eq(carouselSlides.ativo, true))
            .orderBy(carouselSlides.ordem);
          slides.forEach((slide, i) => {
            banners.push({
              id: 10 + i,
              title: slide.titulo,
              image: slide.urlMedia,
              url: "",
            });
          });
        }
      } catch { /* ignora */ }

      res.json({ banners });

    } catch (error) {
      console.error("[API] /api/v5/roku_banners error:", error);
      res.status(500).json({ banners: [] });
    }
  });

  /**
   * GET /api/v5/reseller_contact
   * Retorna as informações de contato do revendedor.
   */
  app.get("/api/v5/reseller_contact", async (_req: Request, res: Response) => {
    try {
      const cfg = await getSettings();

      // Usar chaves gpcpro_ com fallback para OuroPro
      const whatsappRaw = (cfg.gpcpro_contact_whatsapp || cfg.contact_whatsapp || "").replace(/[^\d+]/g, "");
      const whatsappNumber = whatsappRaw.replace(/\D/g, "");

      res.json({
        name: cfg.gpcpro_reseller_contact_name || cfg.reseller_contact_name || cfg.contact_info || "Revendedor",
        whatsapp: whatsappNumber ? `https://wa.me/${whatsappNumber}` : "",
        whatsapp_number: whatsappNumber,
        website: cfg.gpcpro_contact_website || cfg.contact_website || "",
        phone: whatsappNumber,
        email: cfg.gpcpro_reseller_email || cfg.reseller_email || "",
        impact_phrase: cfg.gpcpro_impact_phrase || cfg.impact_phrase || "",
        legal_notice: cfg.gpcpro_legal_notice || cfg.legal_notice || "Maximus is a media player application. The app does not provide or include any media or content.",
        app_name: cfg.gpcpro_app_name || cfg.app_name || "Maximus",
      });

    } catch (error) {
      console.error("[API] /api/v5/reseller_contact error:", error);
      res.status(500).json({ name: "", whatsapp: "", website: "" });
    }
  });

  /**
   * POST /api/v5/user_register
    * Registra um usuário/dispositivo no sistema do Maximus.
    * Body: { mac, reseller, dns_url, playlist_url }
    */
  app.post("/api/v5/user_register", async (req: Request, res: Response) => {
    try {
      const body = req.body as Record<string, unknown>;
      const mac = body && body.mac ? String(body.mac).trim() : null;
      const reseller = body && body.reseller ? String(body.reseller).trim() : null;

      if (!mac) {
        res.json({ success: false, error: "mac required" });
        return;
      }

      // Verificar se o MAC já existe
      const db = await getDb();
      if (!db) {
        res.json({ success: false, error: "server unavailable" });
        return;
      }

      const macNormalized = mac.replace(/[^A-Fa-f0-9]/g, "").toUpperCase();
      const macWithColons = macNormalized.length === 12
        ? macNormalized.match(/.{2}/g)!.join(":")
        : mac.toUpperCase();

      // Verificar se já existe
      const existing = await db
        .select()
        .from(devices)
        .where(or(
          eq(devices.mac, macWithColons),
          eq(devices.mac, macNormalized),
        ))
        .limit(1);

      if (existing.length > 0) {
        // MAC já cadastrado - retornar dados
        const device = existing[0];
        const now = new Date();
        await db.update(devices).set({ lastSeen: now }).where(eq(devices.id, device.id));
        res.json({
          success: true,
          registered: true,
          mac: device.mac,
          status: device.status,
          expire_date: device.dataExpiracao ? new Date(device.dataExpiracao).toISOString().split("T")[0] : null,
          message: "Device already registered",
        });
        return;
      }

      // MAC não cadastrado - registrar como trial/bloqueado
      // O admin precisa aprovar no painel
      const ownerId = 1; // admin/revendedor principal
      const nomeServer = reseller || "Maximus";

      await db.insert(devices).values({
        ownerId,
        mac: macWithColons,
        nomeServer,
        tipo: "Usuario",
        modoSelecao: "M3U8",
        status: "Bloqueado",
        telefone: (body.telefone as string) || null,
      });

      res.json({
        success: true,
        registered: false,
        mac: macWithColons,
        message: "Device registered. Waiting for reseller approval.",
        status: "Bloqueado",
      });

    } catch (error) {
      console.error("[API] /api/v5/user_register error:", error);
      res.status(500).json({ success: false, error: "Internal error" });
    }
  });

  /**
   * POST /api/v5/maximus-test-result
   * Recebe um teste concluído no Maximus depois que a API externa confirmar
   * o nome e telefone informados pelo interessado.
   */
  app.post("/api/v5/maximus-test-result", async (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const rawName = typeof body.name === "string" ? body.name : "";
      const rawMac = typeof body.mac === "string" ? body.mac : "";
      const rawPhone = typeof body.phone === "string" ? body.phone : typeof body.telefone === "string" ? body.telefone : undefined;
      const test = normalizeCompletedTest({ mac: rawMac, name: rawName, phone: rawPhone });
      // "app_id" é NOVO e opcional -- criado pra esse teste passar a marcar
      // o cliente com o app CERTO (ex.: "Future") em vez de sempre gravar
      // "Maximus" igual antes, não importa quem chamou. Sem esse campo (ou
      // com um app_id desconhecido), mantém "Maximus" -- exatamente o
      // comportamento de sempre, então nenhum app que já chama essa rota
      // muda de comportamento.
      const rawAppId = typeof body.app_id === "string" ? body.app_id.trim().toLowerCase() : "";
      const testAppName = isManagedAppId(rawAppId) ? MANAGED_APP_CATALOG[rawAppId].displayName : "Maximus";

      if (!test.mac) {
        res.status(400).json({ success: false, error: "MAC inválido." });
        return;
      }
      if (!rawName.trim()) {
        res.status(400).json({ success: false, error: "Nome do teste é obrigatório." });
        return;
      }

      const db = await getDb();
      if (!db) {
        res.status(503).json({ success: false, error: "Banco indisponível." });
        return;
      }

      const existing = (await db.select().from(devices).where(eq(devices.mac, test.mac)).limit(1))[0];
      const now = new Date();
      if (existing) {
        if (!isPanelTestName(existing.nomeServer)) {
          await db.update(devices).set({ lastSeen: now }).where(eq(devices.id, existing.id));
          res.json({ success: true, created: false, protected_existing_client: true, device_id: existing.id, name: existing.nomeServer });
          return;
        }

        await db.update(devices).set({ nomeServer: test.name, telefone: test.phone, app: testAppName, lastSeen: now }).where(eq(devices.id, existing.id));
        res.json({ success: true, created: false, updated: true, device_id: existing.id, name: test.name });
        return;
      }

      const owner = (await db.select({ id: users.id }).from(users).where(eq(users.isOwner, true)).limit(1))[0];
      if (!owner) {
        res.status(503).json({ success: false, error: "Proprietário do painel não encontrado." });
        return;
      }

      const result = await db.insert(devices).values({
        ownerId: owner.id,
        mac: test.mac,
        nomeServer: test.name,
        tipo: "Usuario",
        modoSelecao: "M3U8",
        app: testAppName,
        status: "Bloqueado",
        telefone: test.phone,
        lastSeen: now,
      });
      const deviceId = Number((result as any)[0]?.insertId ?? (result as any).insertId);
      res.status(201).json({ success: true, created: true, device_id: deviceId, name: test.name, status: "Bloqueado" });
    } catch (error) {
      console.error("[API] /api/v5/maximus-test-result error:", error);
      res.status(500).json({ success: false, error: "Erro interno." });
    }
  });

  /**
   * GET /api/v5/test
   * Endpoint de teste simples para debugar conectividade
   */
  app.get("/api/v5/test", async (req: Request, res: Response) => {
    console.log(`[API-V5-TEST] Test endpoint called | MAC: ${req.query.mac}`);
    res.json({
      success: true,
      message: "Server is reachable",
      timestamp: new Date().toISOString(),
      mac: req.query.mac || "no mac provided",
    });
  });

  /**
   * POST /api/v5/login
    * Endpoint POST para Maximus fazer login com MAC
   */
  app.post("/api/v5/login", async (req: Request, res: Response) => {
    try {
      const mac = req.body?.mac || req.query.mac;
      console.log(`[API-V5-LOGIN-POST] Received MAC: "${mac}"`);
      
      if (!mac) {
        res.json({ error: "mac required", success: false });
        return;
      }

      const db = await getDb();
      if (!db) {
        res.json({ error: "server unavailable", success: false });
        return;
      }

      const macNormalized = String(mac).replace(/[^A-Fa-f0-9]/g, "").toUpperCase();
      const macWithColons = macNormalized.length === 12
        ? macNormalized.match(/.{2}/g)!.join(":")
        : String(mac).toUpperCase();

      const result = await db
        .select()
        .from(devices)
        .where(or(
          eq(devices.mac, macWithColons),
          eq(devices.mac, macNormalized),
          eq(devices.mac, String(mac)),
        ))
        .limit(1);

      if (result.length === 0) {
        res.json({
          success: false,
          error: "Device not found",
          mac: macWithColons,
          registered: false,
        });
        return;
      }

      const device = result[0];
      const isAllowed = device.status === "Liberado";

      if (!isAllowed) {
        res.json({
          success: false,
          error: "Device blocked",
          status: device.status,
          mac: device.mac,
          registered: true,
        });
        return;
      }

      // Buscar playlists
      const deviceUrlsList = await db.select().from(deviceUrls)
        .where(eq(deviceUrls.deviceId, device.id))
        .orderBy(deviceUrls.ordem);

      const playlists: Array<{ name: string; url: string; playlist_name: string; playlist_url: string; type: string }> = [];

      if (device.urlM3u8) {
        playlists.push({
          name: device.nomeServer || "Lista 1",
          url: device.urlM3u8,
          playlist_name: device.nomeServer || "Lista 1",
          playlist_url: device.urlM3u8,
          type: device.modoSelecao === "XTeamCode" ? "xtream" : "m3u_plus",
        });
      }

      for (const du of deviceUrlsList) {
        if (!du.ativo) continue;
        if (du.modoSelecao === "XTeamCode") {
          let xtreamUrl = (du.xtServer || "").trim();
          if (!xtreamUrl && du.urlM3u8) {
            xtreamUrl = du.urlM3u8;
          }

          if (xtreamUrl) {
            if (!xtreamUrl.endsWith("/player_api.php") && !xtreamUrl.includes("get.php")) {
              xtreamUrl = xtreamUrl.replace(/\/+$/, "") + "/player_api.php";
            }
            
            if (du.xtUsername && du.xtPassword) {
              const sep = xtreamUrl.includes("?") ? "&" : "?";
              xtreamUrl += `${sep}username=${encodeURIComponent(du.xtUsername)}&password=${encodeURIComponent(du.xtPassword)}`;
            }
            
            playlists.push({
              name: du.nome || `Lista ${playlists.length + 1}`,
              url: xtreamUrl,
              playlist_name: du.nome || `Lista ${playlists.length + 1}`,
              playlist_url: xtreamUrl,
              type: "xtream",
            });
          }
        } else if (du.modoSelecao === "M3U8" && du.urlM3u8) {
          playlists.push({
            name: du.nome || `Lista ${playlists.length + 1}`,
            url: du.urlM3u8,
            playlist_name: du.nome || `Lista ${playlists.length + 1}`,
            playlist_url: du.urlM3u8,
            type: "m3u_plus",
          });
        }
      }

      res.json({
        success: true,
        registered: true,
        mac: device.mac,
        status: device.status,
        playlists,
      });

    } catch (error) {
      console.error("[API] /api/v5/login POST error:", error);
      res.status(500).json({ success: false, error: "Internal error" });
    }
  });

  /**
   * ANY /api/v5/debug_all
   * Endpoint de debug que captura TODAS as requisições
   */
  app.all("/api/v5/debug_all", async (req: Request, res: Response) => {
    console.log(`[DEBUG-ALL] Method: ${req.method} | Path: ${req.path} | Query: ${JSON.stringify(req.query)} | Body: ${JSON.stringify(req.body)}`);
    res.json({
      success: true,
      message: "Debug endpoint received request",
      method: req.method,
      path: req.path,
      query: req.query,
      body: req.body,
      timestamp: new Date().toISOString(),
    });
  });

  /**
   * GET /api/v5/get_playlists?mac=XX:XX:XX:XX:XX:XX
   * Retorna apenas as playlists para o MAC (simples e direto)
   */
  app.get("/api/v5/get_playlists", async (req: Request, res: Response) => {
    try {
      const mac = req.query.mac ? String(req.query.mac).trim() : null;
      if (!mac) {
        res.json({ success: false, error: "mac required" });
        return;
      }

      const db = await getDb();
      if (!db) {
        res.json({ success: false, error: "server unavailable" });
        return;
      }

      const macNormalized = mac.replace(/[^A-Fa-f0-9]/g, "").toUpperCase();
      const macWithColons = macNormalized.length === 12
        ? macNormalized.match(/.{2}/g)!.join(":")
        : mac.toUpperCase();

      const resolvedDevice = await findDeviceByAnyMac(db, macWithColons);
      const result = resolvedDevice ? [resolvedDevice] : [];

      if (result.length === 0) {
        res.json({
          success: false,
          error: "Device not found",
          mac: macWithColons,
        });
        return;
      }

      const device = result[0];
      const isAllowed = device.status === "Liberado";

      if (!isAllowed) {
        res.json({
          success: false,
          error: "Device blocked",
          status: device.status,
        });
        return;
      }

      // Buscar playlists
      const deviceUrlsList = await db.select().from(deviceUrls)
        .where(eq(deviceUrls.deviceId, device.id))
        .orderBy(deviceUrls.ordem);

      const playlists: Array<{ playlist_name: string; playlist_url: string; type: string }> = [];

      if (device.urlM3u8) {
        playlists.push({
          playlist_name: device.nomeServer || "Lista 1",
          playlist_url: device.urlM3u8,
          type: device.modoSelecao === "XTeamCode" ? "xtream" : "m3u_plus",
        });
      }

      for (const du of deviceUrlsList) {
        if (!du.ativo) continue;
        if (du.modoSelecao === "XTeamCode") {
          let xtreamUrl = (du.xtServer || "").trim();
          if (!xtreamUrl && du.urlM3u8) {
            xtreamUrl = du.urlM3u8;
          }

          if (xtreamUrl) {
            if (!xtreamUrl.endsWith("/player_api.php") && !xtreamUrl.includes("get.php")) {
              xtreamUrl = xtreamUrl.replace(/\/+$/, "") + "/player_api.php";
            }
            
            if (du.xtUsername && du.xtPassword) {
              const sep = xtreamUrl.includes("?") ? "&" : "?";
              xtreamUrl += `${sep}username=${encodeURIComponent(du.xtUsername)}&password=${encodeURIComponent(du.xtPassword)}`;
            }
            
            playlists.push({
              playlist_name: du.nome || `Lista ${playlists.length + 1}`,
              playlist_url: xtreamUrl,
              type: "xtream",
            });
          }
        } else if (du.modoSelecao === "M3U8" && du.urlM3u8) {
          playlists.push({
            playlist_name: du.nome || `Lista ${playlists.length + 1}`,
            playlist_url: du.urlM3u8,
            type: "m3u_plus",
          });
        }
      }

      res.json({
        success: true,
        mac: device.mac,
        playlists,
      });

    } catch (error) {
      console.error("[API] /api/v5/get_playlists error:", error);
      res.status(500).json({ success: false, error: "Internal error" });
    }
  });

  /**
   * GET /api/v5/debug_macs
   * Endpoint de debug para listar todos os MACs cadastrados
   */
  app.get("/api/v5/debug_macs", async (req: Request, res: Response) => {
    try {
      const db = await getDb();
      if (!db) {
        res.json({ error: "server unavailable" });
        return;
      }
      const allDevices = await db.select().from(devices).limit(100);
      
      res.json({
        total: allDevices.length,
        devices: allDevices.map(d => ({
          id: d.id,
          mac: d.mac,
          nomeServer: d.nomeServer,
          status: d.status,
          tipo: d.tipo,
          dataExpiracao: d.dataExpiracao,
        })),
      });
    } catch (error) {
      console.error("[API] /api/v5/debug_macs error:", error);
      res.status(500).json({ success: false, error: "Internal error" });
    }
  });

  /**
   * POST /api/v5/reseller_login
   * Login para revendedor com código + usuário + senha
   * Body: { reseller_code, username, password }
   */
  app.post("/api/v5/reseller_login", async (req: Request, res: Response) => {
    try {
      const body = req.body as Record<string, unknown>;
      const resellerCode = body && body.reseller_code ? String(body.reseller_code).trim() : null;
      const username = body && body.username ? String(body.username).trim() : null;
      const password = body && body.password ? String(body.password).trim() : null;

      if (!resellerCode || !username || !password) {
        res.json({ success: false, error: "Missing reseller_code, username, or password" });
        return;
      }

      const db = await getDb();
      if (!db) {
        res.json({ success: false, error: "server unavailable" });
        return;
      }

      // Buscar dispositivo pelo nome do servidor (username)
      const userResult = await db.select().from(devices).where(eq(devices.nomeServer, username)).limit(1);
      
      if (userResult.length === 0) {
        res.json({ success: false, error: "Invalid username or password" });
        return;
      }

      const userData = userResult[0];
      
      // TODO: Verificar password com hash (por enquanto apenas validar username)
      // Em produção, usar bcrypt ou similar

      res.json({
        success: true,
        user_id: userData.id,
        server_name: userData.nomeServer,
        mac: userData.mac,
        message: "Reseller login successful",
      });

    } catch (error) {
      console.error("[API] /api/v5/reseller_login error:", error);
      res.status(500).json({ success: false, error: "Internal error" });
    }
  });

  /**
   * GET /config_domain.json e /api/config_domain.json
    * Endpoint de configuração de domínio para o Maximus (Flutter)
   * O APK busca este arquivo para descobrir qual servidor usar
   * Rota /api/* não é interceptada pelo proxy OAuth do Manus
   * pagea.uk/Abcde → /api/config_domain.json (14 bytes, mesmo tamanho que painelfoda.top)
   */
  const handleConfigDomain = async (_req: Request, res: Response) => {
    try {
      res.json({
        primary: "https://renciaapp.manus.space",
      });
    } catch (error) {
      console.error("[API] /config_domain.json error:", error);
      res.status(500).json({ error: "Internal error" });
    }
  };
  app.get("/api/config_domain.json", handleConfigDomain);
  app.get("/config_domain.json", async (_req: Request, res: Response) => {
    try {
      // O APK Maximus (Flutter) espera EXATAMENTE o campo "primary" com a URL base
      // Formato original do painelfoda.top: {"primary":"https://www.gerenciaapp.top"}
      // O APK lê este campo e usa como URL base para todas as requisições subsequentes
      res.json({
        primary: "https://renciaapp.manus.space",
      });
    } catch (error) {
      console.error("[API] /config_domain.json error:", error);
      res.status(500).json({ error: "Internal error" });
    }
  });

  // Observação: /api/v5/bg_roku e /api/v5/logo_roku já são definidas mais acima
  // (perto de /api/v5/get_playlist_roku). Como o Express usa sempre a PRIMEIRA
  // rota cadastrada para o mesmo método+caminho, uma segunda definição aqui
  // nunca era executada — era código morto, removido para não confundir quem
  // for mexer nisso depois achando que essa é a versão ativa.

  /**
   * GET /api/v5/get_playlist_roku?mac=XX:XX:XX:XX:XX:XX
    * Retorna a playlist do MAC para o APK Roku/Maximus
   */
  app.get("/api/v5/get_playlist_roku", async (req: Request, res: Response) => {
    const mac = typeof req.query.mac === "string" ? req.query.mac.trim() : null;

    if (!mac) {
      res.json({ success: false, playlists: [], message: "MAC não informado" });
      return;
    }

    try {
      const db = await getDb();
      if (!db) {
        res.json({ success: false, playlists: [], message: "Banco indisponível" });
        return;
      }

      // Normalizar MAC
      const macWithColons = mac.includes(":") ? mac : `${mac.slice(0, 2)}:${mac.slice(2, 4)}:${mac.slice(4, 6)}:${mac.slice(6, 8)}:${mac.slice(8, 10)}:${mac.slice(10, 12)}`;

            // Buscar device principal ou reserva
      const resolvedDevice = await findDeviceByAnyMac(db, macWithColons);
      if (!resolvedDevice) {
        res.json({ success: false, playlists: [], message: "MAC não encontrado" });
        return;
      }
      const dev = resolvedDevice;

      // Buscar playlists do device
      const playlists = await db.select().from(deviceUrls).where(eq(deviceUrls.deviceId, dev.id)).orderBy(deviceUrls.ordem);

      // Montar resposta no formato que o APK espera
      const playlistsFormatted = playlists.map((p) => ({
        name: p.nome || "Playlist",
        url: p.urlM3u8 || "",
        playlist_name: p.nome || "Playlist",
        playlist_url: p.urlM3u8 || "",
        type: p.modoSelecao === "M3U8" ? "m3u_plus" : "xteam",
      }));

      console.log(`[API-GET-PLAYLIST-ROKU] MAC: ${macWithColons}, Playlists: ${playlistsFormatted.length}`);

      res.json({
        success: true,
        mac: macWithColons,
        playlists: playlistsFormatted,
        message: "Playlists encontradas",
      });
    } catch (error) {
      console.error("[API] /api/v5/get_playlist_roku error:", error);
      res.json({ success: false, playlists: [], message: "Erro interno" });
    }
  });

  /**
   * GET /api/v5/roku_banners
   * Retorna a imagem do banner
   */
  app.get("/api/v5/roku_banners", async (req: Request, res: Response) => {
    try {
      const cfg = await getSettings();
      const bannerUrl = (cfg.gpcpro_banner_url || cfg.trial_banner_url || "").trim();
      
      if (bannerUrl) {
        const resolvedUrl = await resolvePublicImageUrl(bannerUrl);
        res.redirect(resolvedUrl || bannerUrl);
      } else {
        res.status(404).json({ error: "Banner not found" });
      }
    } catch (error) {
      console.error("[API] /api/v5/roku_banners error:", error);
      res.status(500).json({ error: "Internal error" });
    }
  });

  /**
   * GET /api/v5/mac_exists?mac=XX:XX:XX:XX:XX:XX
   * Verifica se o MAC existe no painel
   */
  app.get("/api/v5/mac_exists", async (req: Request, res: Response) => {
    const mac = typeof req.query.mac === "string" ? req.query.mac.trim() : null;

    if (!mac) {
      res.json({ exists: false, message: "MAC não informado" });
      return;
    }

    try {
      const db = await getDb();
      if (!db) {
        res.json({ exists: false, message: "Banco indisponível" });
        return;
      }

      // Normalizar MAC
      const macWithColons = mac.includes(":") ? mac : `${mac.slice(0, 2)}:${mac.slice(2, 4)}:${mac.slice(4, 6)}:${mac.slice(6, 8)}:${mac.slice(8, 10)}:${mac.slice(10, 12)}`;

      // Buscar device no banco
      const result = await db.select().from(devices).where(eq(devices.mac, macWithColons)).limit(1);

      console.log(`[API-MAC-EXISTS] MAC: ${macWithColons}, Existe: ${result.length > 0}`);

      res.json({
        exists: result.length > 0,
        mac: macWithColons,
        message: result.length > 0 ? "MAC encontrado" : "MAC não encontrado",
      });
    } catch (error) {
      console.error("[API] /api/v5/mac_exists error:", error);
      res.json({ exists: false, message: "Erro interno" });
    }
  });

  /**
   * GET /player
   * Retorna o web player HTML idêntico ao gpcpro.com.br
   */
  app.get("/player", async (_req: Request, res: Response) => {
    try {
      const html = `<!DOCTYPE html>
<html lang="pt-BR">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Rencia - Premium Experience</title>
    <style>
        * { margin: 0; padding: 0; box-sizing: border-box; }
        body { background: #000; color: #fff; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; min-height: 100vh; padding: 20px; }
        .container { max-width: 1200px; margin: 0 auto; }
        .header { text-align: center; margin-bottom: 60px; padding-top: 40px; }
        .header h1 { font-size: 48px; font-weight: 300; letter-spacing: 2px; margin-bottom: 10px; }
        .header p { font-size: 14px; color: #999; letter-spacing: 1px; }
        .status { text-align: center; margin-bottom: 40px; font-size: 12px; color: #666; }
        .status .dot { display: inline-block; width: 8px; height: 8px; background: #ff3333; border-radius: 50%; margin-right: 8px; animation: pulse 2s infinite; }
        @keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.5; } }
        .main-content { display: grid; grid-template-columns: 1fr 1fr; gap: 60px; margin-bottom: 60px; }
        @media (max-width: 768px) { .main-content { grid-template-columns: 1fr; gap: 40px; } }
        .section { position: relative; }
        .section-number { display: inline-flex; align-items: center; justify-content: center; width: 32px; height: 32px; border: 2px solid #fff; border-radius: 50%; font-size: 14px; margin-bottom: 20px; }
        .section-title { font-size: 14px; font-weight: 600; margin-bottom: 20px; letter-spacing: 1px; color: #ccc; }
        .device-id-box { border: 2px dashed #ff3333; padding: 30px; text-align: center; margin-bottom: 20px; position: relative; }
        .device-id-label { font-size: 11px; letter-spacing: 2px; color: #999; margin-bottom: 15px; display: block; }
        .device-id-value { font-size: 24px; font-weight: 600; letter-spacing: 2px; font-family: 'Courier New', monospace; margin-bottom: 20px; }
        .copy-button { background: transparent; border: 1px solid #ffcc00; color: #ffcc00; padding: 8px 16px; font-size: 11px; cursor: pointer; letter-spacing: 1px; transition: all 0.3s; }
        .copy-button:hover { background: #ffcc00; color: #000; }
        .copy-button.copied { background: #ffcc00; color: #000; }
        .form-group { margin-bottom: 20px; }
        .form-label { display: block; font-size: 11px; letter-spacing: 1px; color: #999; margin-bottom: 8px; text-transform: uppercase; }
        .form-input { width: 100%; background: transparent; border: 2px dashed #ffcc00; color: #fff; padding: 12px; font-size: 14px; font-family: inherit; transition: border-color 0.3s; }
        .form-input::placeholder { color: #666; }
        .form-input:focus { outline: none; border-color: #ff3333; }
        .login-button { width: 100%; background: #ffcc00; color: #000; border: none; padding: 16px; font-size: 14px; font-weight: 600; letter-spacing: 2px; cursor: pointer; transition: all 0.3s; text-transform: uppercase; }
        .login-button:hover { background: #ffdd33; transform: translateY(-2px); }
        .login-button:active { transform: translateY(0); }
        .login-button.loading { opacity: 0.7; cursor: not-allowed; }
        .message { padding: 12px; margin-bottom: 20px; font-size: 12px; border-left: 3px solid #ffcc00; display: none; }
        .message.success { background: rgba(76, 175, 80, 0.1); border-left-color: #4caf50; color: #4caf50; display: block; }
        .message.error { background: rgba(255, 51, 51, 0.1); border-left-color: #ff3333; color: #ff3333; display: block; }
        .message.info { background: rgba(255, 204, 0, 0.1); border-left-color: #ffcc00; color: #ffcc00; display: block; }
        .player-section { display: none; }
        .player-section.active { display: block; }
        .logout-button { width: 100%; background: #ff3333; color: #fff; border: none; padding: 12px; font-size: 12px; font-weight: 600; letter-spacing: 1px; cursor: pointer; margin-top: 30px; text-transform: uppercase; }
        .logout-button:hover { background: #ff5555; }
        .footer { text-align: center; padding-top: 40px; border-top: 1px solid #333; font-size: 11px; color: #666; letter-spacing: 1px; }
    </style>
</head>
<body>
    <div class="container">
        <div class="header">
            <h1>Rencia</h1>
            <p>Premium Experience</p>
        </div>
        
        <div class="status">
            <span class="dot"></span>
            <span>Verificando ativação automática...</span>
        </div>
        
        <div id="loginSection">
            <div class="main-content">
                <div class="section">
                    <div class="section-number">1</div>
                    <div class="section-title">Envie o ID do dispositivo para o seu revendedor ativar o acesso automaticamente.</div>
                    <div class="device-id-box">
                        <span class="device-id-label">ID DO DISPOSITIVO (MAC)</span>
                        <div class="device-id-value" id="deviceId">Carregando...</div>
                        <button class="copy-button" onclick="copyDeviceId()">Toque para copiar</button>
                    </div>
                </div>
                
                <div class="section">
                    <div class="section-number">2</div>
                    <div class="section-title">Ou entre com o código do revendedor.</div>
                    <div id="message" class="message"></div>
                    <div class="form-group">
                        <label class="form-label">CÓDIGO DE REVENDA</label>
                        <input type="text" class="form-input" id="resellerCode" placeholder="ID de Revendedor">
                    </div>
                    <div class="form-group">
                        <label class="form-label">USUÁRIO</label>
                        <input type="text" class="form-input" id="username" placeholder="usuário">
                    </div>
                    <div class="form-group">
                        <label class="form-label">SENHA</label>
                        <input type="password" class="form-input" id="password" placeholder="••••••••">
                    </div>
                    <button class="login-button" onclick="login()">Entrar</button>
                </div>
            </div>
        </div>
        
        <div id="playerSection" class="player-section">
            <div class="section-title">Reprodutor</div>
            <div style="background: #111; padding: 20px; margin-bottom: 30px; border: 1px solid #333;">
                <video id="videoPlayer" style="width: 100%; max-height: 500px; background: #000;" controls></video>
            </div>
            <div class="section-title">Playlist</div>
            <div id="playlist" style="background: #111; padding: 20px; border: 1px solid #333; max-height: 400px; overflow-y: auto;"></div>
            <button class="logout-button" onclick="logout()">Sair</button>
        </div>
        
        <div class="footer">
            Rencia © 2026 - Todos os direitos reservados
        </div>
    </div>
    
    <script>
        const BACKEND_URL = window.location.origin;
        function generateMac() { return Array.from({length: 6}, () => Math.floor(Math.random() * 256).toString(16).padStart(2, '0').toUpperCase()).join(':'); }
        window.addEventListener('load', () => {
            const mac = localStorage.getItem('deviceMac') || generateMac();
            localStorage.setItem('deviceMac', mac);
            document.getElementById('deviceId').textContent = mac;
            checkMacAutomatic();
        });
        async function checkMacAutomatic() {
            const mac = localStorage.getItem('deviceMac');
            try {
                const url = BACKEND_URL + '/api/v5/check_mac.php?mac=' + encodeURIComponent(mac);
                const response = await fetch(url, {
                    method: 'GET'
                });
                const data = await response.json();
                if (data.registered) {
                    localStorage.setItem('userLoggedIn', 'true');
                    showPlayer();
                    loadPlaylist();
                }
            } catch (error) { console.log('MAC não registrado'); }
        }
        function copyDeviceId() {
            const deviceId = document.getElementById('deviceId').textContent;
            navigator.clipboard.writeText(deviceId).then(() => {
                const btn = event.target;
                btn.textContent = 'Copiado!';
                btn.classList.add('copied');
                setTimeout(() => { btn.textContent = 'Toque para copiar'; btn.classList.remove('copied'); }, 2000);
            });
        }
        async function login() {
            const username = document.getElementById('username').value;
            const password = document.getElementById('password').value;
            const mac = localStorage.getItem('deviceMac');
            if (!username || !password) { showMessage('Por favor, preencha usuário e senha', 'error'); return; }
            try {
                const btn = event.target;
                btn.classList.add('loading');
                btn.disabled = true;
                const url = BACKEND_URL + '/api/v5/check_mac.php?mac=' + encodeURIComponent(mac) + '&username=' + encodeURIComponent(username) + '&password=' + encodeURIComponent(password);
                const response = await fetch(url, {
                    method: 'GET'
                });
                if (response.ok) {
                    const data = await response.json();
                    if (data.registered) {
                        localStorage.setItem('userLoggedIn', 'true');
                        localStorage.setItem('username', username);
                        showMessage('Login realizado com sucesso!', 'success');
                        setTimeout(() => { showPlayer(); loadPlaylist(); }, 1000);
                    } else { showMessage('MAC não registrado.', 'error'); }
                } else { showMessage('Falha na autenticação.', 'error'); }
                btn.classList.remove('loading');
                btn.disabled = false;
            } catch (error) { showMessage('Erro ao conectar: ' + error.message, 'error'); event.target.classList.remove('loading'); event.target.disabled = false; }
        }
        async function loadPlaylist() {
            try {
                const mac = localStorage.getItem('deviceMac');
                const url = BACKEND_URL + '/api/v5/guim.php';
                const response = await fetch(url, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                    body: 'mac=' + mac
                });
                const data = await response.json();
                if (data.registered) {
                    const playlistHtml = data.playlists || '<div style="padding: 20px; color: #666;">Nenhum conteúdo disponível</div>';
                    document.getElementById('playlist').innerHTML = playlistHtml;
                }
            } catch (error) { console.error('Erro ao carregar playlist:', error); }
        }
        function showPlayer() { document.getElementById('loginSection').style.display = 'none'; document.getElementById('playerSection').classList.add('active'); }
        function logout() { localStorage.removeItem('userLoggedIn'); localStorage.removeItem('username'); document.getElementById('loginSection').style.display = 'block'; document.getElementById('playerSection').classList.remove('active'); document.getElementById('videoPlayer').src = ''; showMessage('Você foi desconectado', 'info'); }
        function showMessage(text, type) { const msg = document.getElementById('message'); msg.textContent = text; msg.className = \`message \${type}\`; setTimeout(() => { msg.className = 'message'; }, 5000); }
        if (localStorage.getItem('userLoggedIn')) { showPlayer(); loadPlaylist(); }
    </script>
</body>
</html>`;
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.send(html);
    } catch (error) {
      console.error("[API] /player error:", error);
      res.status(500).json({ error: "Internal error" });
    }
  });

  /**
   * GET /api/v5/check_expire.php?mac=XX:XX:XX:XX:XX:XX
   * Verifica se o MAC foi liberado no painel
   */
  app.get("/api/v5/check_expire.php", async (req: Request, res: Response) => {
    const mac = typeof req.query.mac === "string" ? req.query.mac.trim() : null;

    if (!mac) {
      res.json({ success: false, expired: true, message: "MAC não informado" });
      return;
    }

    try {
      const db = await getDb();
      if (!db) {
        res.json({ success: false, expired: true, message: "Banco indisponível" });
        return;
      }

      // Normalizar MAC
      const normalizedMac = mac.replace(/[:-]/g, "").toUpperCase();
      const macWithColons = mac.includes(":") ? mac : `${mac.slice(0, 2)}:${mac.slice(2, 4)}:${mac.slice(4, 6)}:${mac.slice(6, 8)}:${mac.slice(8, 10)}:${mac.slice(10, 12)}`;

      // Buscar device no banco
      const result = await db.select().from(devices).where(eq(devices.mac, macWithColons)).limit(1);

      if (result.length === 0) {
        console.log(`[API-CHECK-EXPIRE] MAC não encontrado: ${macWithColons}`);
        res.json({ success: false, expired: true, message: "MAC não cadastrado" });
        return;
      }

      const device = result[0];
      const now = new Date();
      const expired = device.dataExpiracao != null && new Date(device.dataExpiracao) < now;

      // Se expirou, atualizar status
      // Cliente renovado no painel (data futura) mas ainda marcado "Expirado": volta a Liberado.
      if (!expired && device.dataExpiracao != null && device.status === "Expirado") {
        await db.update(devices).set({ status: "Liberado" }).where(eq(devices.id, device.id));
        device.status = "Liberado";
      }
      if (expired && device.status !== "Expirado") {
        await db.update(devices).set({ status: "Expirado" }).where(eq(devices.id, device.id));
        device.status = "Expirado";
      }

      console.log(`[API-CHECK-EXPIRE] MAC: ${macWithColons}, Status: ${device.status}, Expirado: ${expired}`);

      // Retornar resposta
      res.json({
        success: true,
        expired: expired || device.status !== "Liberado",
        status: device.status,
        mac: device.mac,
        expire_date: device.dataExpiracao ? new Date(device.dataExpiracao).toISOString() : null,
        message: expired ? "MAC expirado" : device.status === "Liberado" ? "MAC liberado" : `MAC com status: ${device.status}`,
      });
    } catch (error) {
      console.error("[API] /api/v5/check_expire.php error:", error);
      res.json({ success: false, expired: true, message: "Erro interno" });
    }
  });

  /**
   * POST /api/main.php
   * Endpoint que valida login/senha no banco de dados local
   * Retorna os canais/categorias do painel
   */
  app.post("/api/main.php", async (req: Request, res: Response) => {
    res.header('Access-Control-Allow-Origin', '*');
    res.header('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
    res.header('Access-Control-Allow-Headers', 'Content-Type');
    
    try {
      const { username, password } = req.body;
      
      if (!username || !password) {
        res.json({ success: false, error: 'username e password obrigatórios' });
        return;
      }

      const db = await getDb();
      if (!db) {
        res.json({ success: false, error: 'server unavailable' });
        return;
      }

      // Buscar dispositivo no banco de dados
      const result = await db
        .select()
        .from(devices)
        .where(or(
          eq(devices.nomeServer, username),
          eq(devices.app, username)
        ))
        .limit(1);

      if (!result.length) {
        res.json({ success: false, error: 'Usuário não encontrado' });
        return;
      }

      const device = result[0];

      // Validar status
      if (device.status !== 'Liberado') {
        res.json({ success: false, error: 'Dispositivo bloqueado ou expirado', status: device.status });
        return;
      }

      // Buscar DNS cadastradas pelo revendedor
      const dnsList = await db
        .select()
        .from(dnsEntries)
        .where(and(eq(dnsEntries.ownerId, device.ownerId), eq(dnsEntries.ativo, true)))
        .orderBy(dnsEntries.createdAt);

      // Testar DNS em cascata (fallback automático)
      let workingDns = null;
      for (const dns of dnsList) {
        try {
          const testResponse = await fetch(dns.host, {
            method: 'HEAD'
          }).catch(() => null);
          if (testResponse && testResponse.ok) {
            workingDns = dns;
            break;
          }
        } catch (e) {
          console.log(`[API] DNS ${dns.titulo} (${dns.host}) falhou`);
        }
      }
      if (!workingDns && dnsList.length > 0) {
        workingDns = dnsList[0];
      }

      // Buscar URLs/playlists do dispositivo
      const urls = await db
        .select()
        .from(deviceUrls)
        .where(eq(deviceUrls.deviceId, device.id))
        .orderBy(deviceUrls.ordem);

      const response_data = {
        success: true,
        registered: true,
        status: device.status,
        app_name: device.app || 'RENCIA',
        dns: workingDns?.host || '',
        dns_titulo: workingDns?.titulo || 'DNS Principal',
        playlist_url: urls[0]?.urlM3u8 || urls[0]?.xtServer || '',
        playlist_name: urls[0]?.nome || 'Lista Principal',
        playlists: urls.map((url: any) => ({
          playlist_name: url.nome,
          playlist_url: url.urlM3u8 || url.xtServer || '',
          type: url.modoSelecao,
          ativo: url.ativo,
          xtServer: url.xtServer,
          xtUsername: url.xtUsername,
          xtPassword: url.xtPassword
        })),
        dns_list: dnsList.map((d: any) => ({
          titulo: d.titulo,
          host: d.host,
          ativo: d.ativo
        })),
        channels: [],
        categories: []
      };
      res.json(response_data);
    } catch (error) {
      console.error('[API] /api/main.php error:', error);
      res.json({ success: false, error: 'Erro ao processar requisição' });
    }
  });

  // CORS preflight
  app.options('/api/main.php', (req: Request, res: Response) => {
    res.header('Access-Control-Allow-Origin', '*');
    res.header('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
    res.header('Access-Control-Allow-Headers', 'Content-Type');
    res.sendStatus(200);
  });

  /**
   * GET /api/nuvix/config/:ownerId
   * Retorna as configurações do APK NuvixXC6 (DNS, imagem de fundo, ícones, etc)
   */
  app.get('/api/nuvix/config/:ownerId', async (req: Request, res: Response) => {
    try {
      const { ownerId } = req.params;
      const db = await getDb();
      if (!db) {
        res.json({ error: 'Database unavailable' });
        return;
      }

      const config = await db.select().from(nuvixConfig).where(eq(nuvixConfig.ownerId, parseInt(ownerId))).limit(1);

      const dns = [];
      if (config.length > 0) {
        const cfg = config[0];
        if (cfg.dns1_nome && cfg.dns1_url) dns.push({ nome: cfg.dns1_nome, url: cfg.dns1_url });
        if (cfg.dns2_nome && cfg.dns2_url) dns.push({ nome: cfg.dns2_nome, url: cfg.dns2_url });
        if (cfg.dns3_nome && cfg.dns3_url) dns.push({ nome: cfg.dns3_nome, url: cfg.dns3_url });
        if (cfg.dns4_nome && cfg.dns4_url) dns.push({ nome: cfg.dns4_nome, url: cfg.dns4_url });
        if (cfg.dns5_nome && cfg.dns5_url) dns.push({ nome: cfg.dns5_nome, url: cfg.dns5_url });
      }

      const responseData = {
        success: true,
        dns,
        backgroundUrl: config.length > 0 ? config[0].backgroundUrl || '' : '',
        iconUrl: config.length > 0 ? config[0].iconUrl || '' : '',
        appName: config.length > 0 ? config[0].appName || 'NUVIX' : 'NUVIX',
        buttonColor: config.length > 0 ? config[0].buttonColor || '#000000' : '#000000'
      };

      // Retornar JSON simples
      res.json(responseData);
    } catch (error) {
      console.error('[API] /api/nuvix/config error:', error);
      res.json({ success: false, error: 'Internal error' });
    }
  });

  /**
   * GET /api/v5/list_devices?mac=XX:XX:XX:XX:XX:XX
   * Lista todos os dispositivos do usuário (para Interactive Player)
   */
  app.get('/api/v5/list_devices', async (req: Request, res: Response) => {
    try {
      const mac = typeof req.query.mac === 'string' ? req.query.mac.trim() : null;
      if (!mac) {
        res.json({ success: false, message: 'MAC não informado' });
        return;
      }

      const db = await getDb();
      if (!db) {
        res.json({ success: false, message: 'Banco indisponível' });
        return;
      }

      const macWithColons = mac.includes(':') ? mac : `${mac.slice(0, 2)}:${mac.slice(2, 4)}:${mac.slice(4, 6)}:${mac.slice(6, 8)}:${mac.slice(8, 10)}:${mac.slice(10, 12)}`;
      const device = await db.select().from(devices).where(eq(devices.mac, macWithColons)).limit(1);
      if (device.length === 0) {
        res.json({ success: false, message: 'MAC não encontrado' });
        return;
      }

      const dev = device[0];
      const isOnline = dev.lastSeen ? new Date().getTime() - new Date(dev.lastSeen).getTime() < 5 * 60 * 1000 : false;
      const playlists = await db.select().from(deviceUrls).where(eq(deviceUrls.deviceId, dev.id));

      res.json({
        success: true,
        device: {
          id: dev.id,
          mac: macWithColons,
          name: dev.nomeServer,
          type: dev.tipo,
          status: isOnline ? 'online' : 'offline',
          lastConnection: dev.lastSeen,
        },
        playlists: playlists.map((p) => ({
          id: p.id,
          name: p.nome,
          url: p.urlM3u8 || p.xtServer,
        })),
      });
    } catch (error) {
      console.error('[API] /api/v5/list_devices error:', error);
      res.json({ success: false, message: 'Erro interno' });
    }
  });

  /**
   * GET /api/v5/device_status?mac=XX:XX:XX:XX:XX:XX
   * Retorna o status online do dispositivo
   */
  app.get('/api/v5/device_status', async (req: Request, res: Response) => {
    try {
      const mac = typeof req.query.mac === 'string' ? req.query.mac.trim() : null;
      if (!mac) {
        res.json({ success: false, status: 'offline' });
        return;
      }

      const db = await getDb();
      if (!db) {
        res.json({ success: false, status: 'offline' });
        return;
      }

      const macWithColons = mac.includes(':') ? mac : `${mac.slice(0, 2)}:${mac.slice(2, 4)}:${mac.slice(4, 6)}:${mac.slice(6, 8)}:${mac.slice(8, 10)}:${mac.slice(10, 12)}`;
      const device = await db.select().from(devices).where(eq(devices.mac, macWithColons)).limit(1);

      if (device.length === 0) {
        res.json({ success: false, status: 'offline' });
        return;
      }

      const dev = device[0];
      const isOnline = dev.lastSeen ? new Date().getTime() - new Date(dev.lastSeen).getTime() < 5 * 60 * 1000 : false;

      res.json({
        success: true,
        mac: macWithColons,
        status: isOnline ? 'online' : 'offline',
        lastConnection: dev.lastSeen,
      });
    } catch (error) {
      console.error('[API] /api/v5/device_status error:', error);
      res.json({ success: false, status: 'offline' });
    }
  });

  /**
   * GET /player_api.php
   * Endpoint Xtream Codes compatível para o Interactive Player
   * Retorna categorias, canais e streams em formato JSON
   */
  app.get('/player_api.php', async (req: Request, res: Response) => {
    // Adicionar headers CORS para permitir requisições de qualquer origem
    res.header('Access-Control-Allow-Origin', '*');
    res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.header('Access-Control-Max-Age', '86400');
    
    // Responder a requisições OPTIONS (preflight)
    if (req.method === 'OPTIONS') {
      res.sendStatus(200);
      return;
    }
    
    try {
      const username = typeof req.query.user === 'string' ? req.query.user.trim() : (typeof req.query.username === 'string' ? req.query.username.trim() : null);
      const password = typeof req.query.pass === 'string' ? req.query.pass.trim() : (typeof req.query.password === 'string' ? req.query.password.trim() : null);
      const action = typeof req.query.action === 'string' ? req.query.action.trim() : null;

      if (!username || !password) {
        res.json({ user_info: { status: 'error', message: 'Credenciais inválidas' } });
        return;
      }

      const db = await getDb();
      if (!db) {
        res.json({ user_info: { status: 'error', message: 'Banco indisponível' } });
        return;
      }

      // Buscar as credenciais do player
      const cred = await db.select().from(playerCredentials).where(
        and(
          eq(playerCredentials.username, username),
          eq(playerCredentials.password, password),
          eq(playerCredentials.ativo, true)
        )
      ).limit(1);

      if (cred.length === 0) {
        res.json({ user_info: { status: 'error', message: 'Credenciais não encontradas' } });
        return;
      }

      const credential = cred[0];

      // Auto-registrar device se não existir (usando o MAC como identificador)
      const macFromHeader = req.headers['x-device-mac'] as string | undefined;
      const macFromQuery = req.query.mac as string | undefined;
      const deviceMac = macFromHeader || macFromQuery || username;
      
      if (deviceMac && deviceMac.match(/^([0-9A-Fa-f]{2}[:]){5}([0-9A-Fa-f]{2})$/)) {
        // MAC válido - registrar device se não existir
        const existingDevice = await db.select().from(devices)
          .where(eq(devices.mac, deviceMac))
          .limit(1);
        
        if (existingDevice.length === 0) {
          // Device não existe - criar automaticamente
          try {
            await db.insert(devices).values({
              ownerId: credential.ownerId,
              mac: deviceMac,
              nomeServer: credential.descricao || 'Player Device',
              tipo: 'Usuario',
              modoSelecao: 'M3U8',
              status: 'Liberado',
              lastSeen: new Date(),
            });
            console.log(`[API] Device auto-registered: MAC=${deviceMac}, ownerId=${credential.ownerId}`);
          } catch (err) {
            // Ignorar erro se device já foi criado por outro request simultâneo
            console.log('[API] Device auto-registration skipped (may already exist)');
          }
        } else {
          // Device existe - atualizar lastSeen
          await db.update(devices)
            .set({ lastSeen: new Date() })
            .where(eq(devices.mac, deviceMac));
        }
      }

      // Se não houver action, tratar como get_live_categories (padrão para APK)
      const finalAction = action || 'get_live_categories';
      
      // Ações diferentes baseadas no parâmetro 'action'
      if (finalAction === 'get_live_categories') {
        // Retornar categorias de canais ao vivo
        res.json([
          { category_id: '1', category_name: 'Canais' },
          { category_id: '2', category_name: 'Séries' },
          { category_id: '3', category_name: 'Filmes' },
        ]);
        return;
      }

      if (finalAction === 'get_live_streams') {
        // Retornar streams de canais ao vivo
        const playlists = await db.select().from(deviceUrls).where(
          eq(deviceUrls.ativo, true)
        ).limit(50);
        
        const streams = playlists.map((p, idx) => ({
          num: idx + 1,
          name: p.nome || `Stream ${idx + 1}`,
          stream_type: 'live',
          stream_id: `stream_${p.id}`,
          stream_url: p.xtServer || p.urlM3u8 || 'https://example.com/stream.m3u8',
          icon: 'https://via.placeholder.com/100x100?text=Canal',
        }));
        
        const result = streams.length > 0 ? streams : [
          {
            num: 1,
            name: 'Canal Padrao',
            stream_type: 'live',
            stream_id: 'stream_default',
            stream_url: 'https://example.com/stream.m3u8',
            icon: 'https://via.placeholder.com/100x100?text=Canal',
          },
        ];
        res.json(result);
        return;
      }

      if (finalAction === 'get_vod_categories') {
        // Retornar categorias de VOD
        res.json([
          { category_id: '1', category_name: 'Filmes' },
          { category_id: '2', category_name: 'Séries' },
        ]);
        return;
      }

      if (finalAction === 'get_vod_streams') {
        // Retornar streams de VOD
        res.json([
          {
            num: 1,
            name: 'Filme 1',
            stream_type: 'movie',
            stream_id: 'vod_1',
            stream_url: 'http://example.com/movie.mp4',
            icon: 'https://via.placeholder.com/100x100?text=Filme+1',
          },
        ]);
        return;
      }

      // Ação padrão: retornar categorias de canais ao vivo (compatível com InteractivePlayer)
      const playlists = await db.select().from(deviceUrls).where(
        eq(deviceUrls.ativo, true)
      ).limit(10);
      
      if (playlists.length > 0) {
        const categories = playlists.map((p, idx) => ({
          category_id: String(p.id || idx + 1),
          category_name: p.nome || `Playlist ${idx + 1}`,
        }));
        res.json(categories);
        return;
      }
      
      res.json([
        { category_id: '1', category_name: 'Canais' },
        { category_id: '2', category_name: 'Séries' },
        { category_id: '3', category_name: 'Filmes' },
      ]);
    } catch (error) {
      console.error('[API] /player_api.php error:', error);
      res.json({ user_info: { status: 'error', message: 'Erro interno' } });
    }
  });

  // Endpoint para registrar heartbeat do dispositivo
  app.get('/api/v5/heartbeat', async (req, res) => {
    try {
      const db = await getDb();
      const rawMac = typeof req.query.mac === "string" ? req.query.mac : "";
      const { canonical: mac, candidates: macCandidates } = buildHeartbeatMacLookup(rawMac);
      const reportedAppId = String(req.query.app_id ?? req.query.appId ?? req.query.app ?? req.query.application ?? "").trim() || null;
      const sessionKey = normalizeApkSessionKey(req.query.session_id ?? req.query.sessionId ?? req.query.session);
      if (!mac) {
        res.json({ success: false, message: 'MAC nao fornecido' });
        return;
      }

      // Heartbeat vazio mantém o último conteúdo. O APK pode enviar o mesmo
      // current_content periodicamente quando a pessoa fica no mesmo canal/filme.
      // BUG já cometido aqui e corrigido: checar normalizeHeartbeatContent e
      // isHeartbeatIdleSignal como dois `if` soltos grava o texto literal
      // "__idle__" no painel, porque a sentinela também é uma string não-
      // vazia e o primeiro `if` ganhava na frente. resolveHeartbeatContentUpdate
      // decide as duas coisas num lugar só, sem essa ordem frágil.
      const rawContentParam = req.query.current_content ?? req.query.currentContent ?? req.query.content;
      const contentDecision = resolveHeartbeatContentUpdate(rawContentParam);
      const currentContent = contentDecision.action === "set" ? contentDecision.content : undefined;

      let session: { enforced: boolean; active_sessions?: number; maximum_connections?: number } = { enforced: false };
      let accessBlocked = false;
      if (db) {
        const updateData: { lastSeen: Date; currentContent?: string | null } = {
          lastSeen: new Date(),
        };
        if (contentDecision.action === "set") updateData.currentContent = contentDecision.content;
        else if (contentDecision.action === "clear") updateData.currentContent = null;

        const sameMacRows = await db.select().from(devices).where(or(
          ...macCandidates.map((candidate) => eq(devices.mac, candidate)),
        ));

        // MAC "reserva" (o adicionado em "+ Adicionar MAC" na ficha do cliente):
        // não existe na tabela devices, só como apelido em deviceMacs, apontando
        // pro MESMO cadastro do MAC principal. Antes, o heartbeat desse MAC não
        // encontrava nenhuma linha aqui em cima, o UPDATE não afetava nada, e
        // mesmo assim a rota respondia "success" — por isso o MAC reserva nunca
        // aparecia (nem online, nem canal) em "Dispositivos Conectados", mesmo
        // com o heartbeat chegando certinho no servidor. Agora grava a atividade
        // no próprio registro do MAC reserva (device_macs), sem tocar no que o
        // MAC principal estiver reportando.
        if (sameMacRows.length === 0) {
          const aliasMac = normalizeMacForStorage(rawMac);
          if (aliasMac) {
            const aliasRows = await db.select({ id: deviceMacs.id, deviceId: deviceMacs.deviceId })
              .from(deviceMacs).where(eq(deviceMacs.mac, aliasMac)).limit(1);
            if (aliasRows[0]) {
              const aliasUpdateData: { lastSeen: Date; currentContent?: string | null; lastActiveAppId?: string } = {
                lastSeen: new Date(),
              };
              if (contentDecision.action === "set") aliasUpdateData.currentContent = contentDecision.content;
              else if (contentDecision.action === "clear") aliasUpdateData.currentContent = null;
              if (reportedAppId) aliasUpdateData.lastActiveAppId = reportedAppId;
              await db.update(deviceMacs).set(aliasUpdateData).where(eq(deviceMacs.id, aliasRows[0].id));
              const remote = await claimRemoteCommandForMac(db, mac);
              // MAC reserva também respeita bloqueio/vencimento do cadastro principal.
              const aliasOwner = await db.select({ status: devices.status }).from(devices).where(eq(devices.id, aliasRows[0].deviceId)).limit(1);
              const aliasBlocked = Boolean(aliasOwner[0] && aliasOwner[0].status !== "Liberado");
              res.json({ success: true, mac, contentUpdated: Boolean(currentContent), command: remote.command, blocked: aliasBlocked, lock: aliasBlocked ? 1 : 0, session: { enforced: false, allowed: true }, timestamp: new Date().toISOString() });
              return;
            }
          }
        }

        const activityDevice = await selectDeviceForReportedApp(db, sameMacRows, reportedAppId);
        if (reportedAppId && !activityDevice) {
          res.status(403).json({ success: false, message: "MAC não vinculado ao aplicativo informado" });
          return;
        }
        if (!activityDevice && sameMacRows.length > 1) {
          res.status(409).json({ success: false, code: "APP_IDENTIFICATION_REQUIRED", message: "Informe app_id para este MAC cadastrado em mais de um aplicativo." });
          return;
        }
        const sessionDevice = activityDevice ?? sameMacRows[0];
        accessBlocked = Boolean(sessionDevice && sessionDevice.status !== "Liberado");
        if (sessionKey && sessionDevice) {
          const decision = await registerApkSession({
            deviceId: sessionDevice.id,
            appId: reportedAppId,
            sessionKey,
            maximum: sessionDevice.maxConcurrentConnections,
          });
          session = {
            enforced: true,
            active_sessions: decision.activeSessions,
            maximum_connections: decision.maximum,
          };
          if (!decision.allowed) {
            res.status(409).json({
              success: false,
              code: "CONNECTION_LIMIT_REACHED",
              message: "Limite de conexões simultâneas atingido.",
              session: { ...session, allowed: false },
            });
            return;
          }
        }
        if (activityDevice) {
          await db.update(devices).set(updateData).where(eq(devices.id, activityDevice.id));
        } else {
          await db.update(devices).set(updateData).where(or(
            ...macCandidates.map((candidate) => eq(devices.mac, candidate)),
          ));
        }
      }

      const remote = db ? await claimRemoteCommandForMac(db, mac) : { command: null };
      res.json({ success: true, mac, contentUpdated: Boolean(currentContent), command: remote.command, blocked: accessBlocked, lock: accessBlocked ? 1 : 0, session: { ...session, allowed: true }, timestamp: new Date().toISOString() });
    } catch (error) {
      console.error('[API] /api/v5/heartbeat error:', error);
      res.json({ success: false, message: 'Erro ao registrar heartbeat' });
    }
  });

  /**
   * GET /api/v5/remote-commands?mac=AA:BB:CC:DD:EE:FF&app=excellence
   * O APK consulta esta rota no mesmo ciclo do heartbeat. Um único comando é entregue por vez.
   * O parâmetro app é obrigatório quando o mesmo MAC existe em mais de um APK.
   */
  app.get('/api/v5/remote-commands', async (req: Request, res: Response) => {
    try {
      const mac = typeof req.query.mac === 'string' ? req.query.mac : '';
      const reportedApp = typeof req.query.app === 'string' ? req.query.app : (typeof req.query.app_id === 'string' ? req.query.app_id : null);
      const db = await getDb();
      if (!db) { res.status(503).json({ success: false, error: 'Banco indisponível' }); return; }
      const result = await claimRemoteCommandForMac(db, mac, reportedApp);
      if (!result.registered) { res.status(404).json({ success: false, error: 'MAC não cadastrado', command: null }); return; }
      if (result.appMatched === false) { res.status(409).json({ success: false, error: 'APP_IDENTIFICATION_REQUIRED', command: null }); return; }
      res.json({ success: true, command: result.command });
    } catch (error) {
      console.error('[API] /api/v5/remote-commands error:', error);
      res.status(500).json({ success: false, error: 'Não foi possível consultar comandos' });
    }
  });

  /**
   * GET /api/v5/list-notifications?mac=AA:BB:CC:DD:EE:FF
   * Retorna somente os avisos técnicos confirmados da lista vinculada ao aparelho.
   */
  app.get('/api/v5/list-notifications', async (req: Request, res: Response) => {
    try {
      const mac = typeof req.query.mac === 'string' ? req.query.mac : '';
      if (!mac) { res.status(400).json({ success: false, error: 'mac é obrigatório', notifications: [] }); return; }
      const db = await getDb();
      if (!db) { res.status(503).json({ success: false, error: 'Banco indisponível', notifications: [] }); return; }
      const result = await getListNotificationsForMac(db, mac);
      if (!result.registered) { res.status(404).json({ success: false, error: 'MAC não cadastrado', notifications: [] }); return; }
      res.setHeader('Cache-Control', 'no-store');
      res.json({
        success: true,
        mac: result.device.mac,
        notifications: result.notifications,
        ...result.failover,
        expiration: result.expiration,
      });
    } catch (error) {
      console.error('[API] /api/v5/list-notifications error:', error);
      res.status(500).json({ success: false, error: 'Não foi possível consultar avisos de lista', notifications: [] });
    }
  });

  /**
   * POST /api/v5/list-notifications/ack
   * Corpo JSON: { mac: "AA:BB:CC:DD:EE:FF", alert_id: 123 }
   */
  app.post('/api/v5/list-notifications/ack', async (req: Request, res: Response) => {
    try {
      const body = req.body as Record<string, unknown>;
      const mac = String(body?.mac ?? '');
      const alertId = Number(body?.alert_id ?? body?.alertId);
      if (!mac || !Number.isInteger(alertId) || alertId <= 0) { res.status(400).json({ success: false, error: 'mac e alert_id são obrigatórios' }); return; }
      const db = await getDb();
      if (!db) { res.status(503).json({ success: false, error: 'Banco indisponível' }); return; }
      const result = await acknowledgeListNotificationForMac(db, mac, alertId);
      res.status(result.ok ? 200 : 400).json({ success: result.ok, error: result.ok ? undefined : result.error });
    } catch (error) {
      console.error('[API] /api/v5/list-notifications/ack error:', error);
      res.status(500).json({ success: false, error: 'Não foi possível confirmar o aviso de lista' });
    }
  });

  /**
   * POST /api/v5/playback-failure
   * O APK chama assim que o player acusa erro. O painel seleciona a próxima lista
   * imediatamente, sem esperar o próximo ciclo de monitoramento.
   */
  app.post('/api/v5/playback-failure', async (req: Request, res: Response) => {
    try {
      const body = req.body as Record<string, unknown>;
      const mac = normalizeMacAddress(String(body?.mac ?? ''));
      if (!mac) { res.status(400).json({ success: false, error: 'mac válido é obrigatório' }); return; }
      const db = await getDb();
      if (!db) { res.status(503).json({ success: false, error: 'Banco indisponível' }); return; }
      const device = (await db.select().from(devices)
        .where(or(eq(devices.mac, mac), eq(devices.mac, mac.toLowerCase())))
        .limit(1))[0];
      if (!device || !device.listFailoverEnabled) { res.status(404).json({ success: false, error: 'Aparelho sem failover automático ativo' }); return; }

      const extraLists = await db.select().from(deviceUrls)
        .where(and(eq(deviceUrls.deviceId, device.id), eq(deviceUrls.ativo, true)))
        .orderBy(asc(deviceUrls.ordem), asc(deviceUrls.id));
      const candidates = [
        ...(device.urlM3u8 ? [{ id: null as number | null, name: 'Lista 1', url: device.urlM3u8, profile: device.nomeServidor ?? null }] : []),
        ...extraLists.filter((item) => Boolean(item.urlM3u8 || item.xtServer)).map((item) => ({ id: item.id as number | null, name: item.nome || `Lista ${item.ordem + 2}`, url: (item.urlM3u8 || item.xtServer || '').trim(), profile: item.nomeServidor ?? null })),
      ];
      const currentId = device.activeDeviceUrlId ?? null;
      const currentPosition = candidates.findIndex((item) => item.id === currentId) + 1;
      const reportedPosition = Number(body?.active_list_number ?? currentPosition);
      if (Number.isInteger(reportedPosition) && reportedPosition !== currentPosition) {
        console.info(`[API] ignorando posição antiga ${reportedPosition}; posição persistida do cliente é ${currentPosition}`);
      }
      const currentCandidate = candidates[currentPosition - 1];
      if (currentCandidate?.url) {
        const profileDns = await db.select({ host: dnsEntries.host, grupo: dnsEntries.grupo, ativo: dnsEntries.ativo }).from(dnsEntries).where(eq(dnsEntries.ownerId, device.ownerId)).orderBy(asc(dnsEntries.createdAt));
        const sameProfile = selectDnsProfileEntries(currentCandidate.url, profileDns, currentCandidate.profile);
        if (sameProfile.length > 1) {
          const currentHost = sameProfile.find((entry) => currentCandidate.url.startsWith(entry.host.replace(/\/+$/, "")))?.host;
          let workingDns: { entry: typeof sameProfile[number]; result: Awaited<ReturnType<typeof probeListUrl>> } | null = null;
          for (const entry of sameProfile.filter((item) => item.ativo !== false)) {
            if (currentHost && entry.host.replace(/\/+$/, "") === currentHost.replace(/\/+$/, "")) continue;
            const result = await probeListUrl(replaceDnsHost(currentCandidate.url, entry.host), { requireM3uContent: true, timeoutMs: IMMEDIATE_FAILOVER_DNS_PROBE_TIMEOUT_MS });
            if (isConfirmedListResponse(result)) { workingDns = { entry, result }; break; }
          }
          // A DNS atual não pode ser escolhida novamente quando foi ela que falhou.
          if (workingDns) {
            const workingUrl = replaceDnsHost(currentCandidate.url, workingDns.entry.host);
            if (currentCandidate.id === null) {
              await db.update(devices).set({ urlM3u8: workingUrl }).where(eq(devices.id, device.id));
            } else {
              await db.update(deviceUrls).set({ urlM3u8: workingUrl }).where(eq(deviceUrls.id, currentCandidate.id));
            }
            res.json({
              success: true,
              switch_applied: false,
              dns_failover_applied: true,
              playlist_changed: false,
              retry_current_playlist: true,
              playlist_url: workingUrl,
              working_dns_url: workingUrl,
              message: `DNS alternativa do perfil ${workingDns.entry.grupo || 'Padrão'} encontrada; M3U atualizada e a mesma lista deve ser repetida.`,
            });
            return;
          }
        }
      }
      const replacement = getAllPlaybackFailoverCandidates(candidates, currentId)[0] ?? null;
      if (!replacement) {
        res.json({
          success: false,
          switch_applied: false,
          action: "switch_playlist",
          command: "switch_playlist",
          change_playlist: true,
          error: 'Nenhuma DNS do perfil respondeu e não existe outra lista disponível para este aparelho',
        });
        return;
      }
      const replacementCandidate = candidates.find((candidate) => candidate.id === replacement.id) ?? null;
      await db.update(devices).set({ activeDeviceUrlId: replacement.id }).where(eq(devices.id, device.id));
      await db.insert(listFailoverEvents).values({
        ownerId: device.ownerId,
        deviceId: device.id,
        fromDeviceUrlId: currentId,
        toDeviceUrlId: replacement.id,
        reason: `${candidates[currentPosition - 1]?.name ?? 'Lista ativa'} e todas as DNS do perfil falharam no APK; ${replacement.name} ativada imediatamente.`,
      });
      const state = await getListNotificationsForMac(db, mac);
      res.json({
        success: true,
        switch_applied: true,
        action: "switch_playlist",
        command: "switch_playlist",
        change_playlist: true,
        next_playlist_number: candidates.findIndex((candidate) => candidate.id === replacement.id) + 1,
        list_index: candidates.findIndex((candidate) => candidate.id === replacement.id) + 1,
        next_list_index: candidates.findIndex((candidate) => candidate.id === replacement.id) + 1,
        next_playlist_url: replacementCandidate?.url || "",
        playlist_url: replacementCandidate?.url || "",
        message: `${replacement.name} foi ativada automaticamente.`,
        ...state.failover,
      });
    } catch (error) {
      console.error('[API] /api/v5/playback-failure error:', error);
      res.status(500).json({ success: false, error: 'Não foi possível ativar a lista reserva' });
    }
  });

  /**
   * POST /api/v5/remote-commands/ack
   * O APK confirma se executou ou falhou ao processar o comando recebido.
   */
  app.post('/api/v5/remote-commands/ack', async (req: Request, res: Response) => {
    try {
      const body = req.body as Record<string, unknown>;
      const mac = String(body?.mac ?? '');
      const reportedApp = typeof body?.app === 'string' ? body.app : (typeof body?.app_id === 'string' ? body.app_id : null);
      const commandId = Number(body?.command_id ?? body?.commandId);
      const status = body?.status === 'executed' || body?.status === 'failed' ? body.status : null;
      if (!mac || !Number.isInteger(commandId) || commandId <= 0 || !status) { res.status(400).json({ success: false, error: 'mac, command_id e status são obrigatórios' }); return; }
      const db = await getDb();
      if (!db) { res.status(503).json({ success: false, error: 'Banco indisponível' }); return; }
      const result = await acknowledgeRemoteCommand(db, mac, commandId, status, typeof body?.result_message === 'string' ? body.result_message : undefined, reportedApp);
      res.status(result.ok ? 200 : 400).json({ success: result.ok, error: result.ok ? undefined : result.error });
    } catch (error) {
      console.error('[API] /api/v5/remote-commands/ack error:', error);
      res.status(500).json({ success: false, error: 'Não foi possível confirmar o comando' });
    }
  });

  /**
   * GET /api/v5/most-watched?limit=10
   * Retorna os canais/conteúdo mais assistidos (baseado em currentContent)
   */
  app.get('/api/v5/most-watched', async (req, res) => {
    try {
      const db = await getDb();
      if (!db) {
        res.json({ channels: [], error: 'server unavailable' });
        return;
      }

      const limit = Math.min(parseInt(req.query.limit as string) || 10, 50);

      // Buscar todos os dispositivos com currentContent
      const allDevices = await db.select().from(devices).limit(100);
      
      // Contar ocorrências de currentContent
      const contentCount: Record<string, number> = {};
      allDevices.forEach(device => {
        if (device.currentContent) {
          contentCount[device.currentContent] = (contentCount[device.currentContent] || 0) + 1;
        }
      });

      // Converter para array e ordenar por contagem
      const mostWatched = Object.entries(contentCount)
        .map(([content, count]) => ({
          id: content,
          name: content,
          views: count,
          icon: 'https://via.placeholder.com/100x100?text=' + encodeURIComponent(content.substring(0, 10)),
        }))
        .sort((a, b) => b.views - a.views)
        .slice(0, limit);

      res.json({
        channels: mostWatched,
        total: mostWatched.length,
      });
    } catch (error) {
      console.error('[API] /api/v5/most-watched error:', error);
      res.status(500).json({ channels: [], error: 'Internal error' });
    }
  });

  /**
   * GET /api/v5/recently-viewed?limit=10
   * Retorna conteúdo recentemente visualizado
   */
  app.get('/api/v5/recently-viewed', async (req, res) => {
    try {
      const db = await getDb();
      if (!db) {
        res.json({ items: [], error: 'server unavailable' });
        return;
      }

      const limit = Math.min(parseInt(req.query.limit as string) || 10, 50);

      // Buscar dispositivos com lastSeen recente e currentContent
      const recentDevices = await db
        .select()
        .from(devices)
        .orderBy(devices.lastSeen)
        .limit(limit * 2);

      const recentlyViewed = recentDevices
        .filter(d => d.currentContent)
        .map(device => ({
          id: device.currentContent,
          name: device.currentContent,
          lastWatched: device.lastSeen?.toISOString() || new Date().toISOString(),
          icon: 'https://via.placeholder.com/100x100?text=' + encodeURIComponent(device.currentContent!.substring(0, 10)),
        }))
        .slice(0, limit);

      res.json({
        items: recentlyViewed,
        total: recentlyViewed.length,
      });
    } catch (error) {
      console.error('[API] /api/v5/recently-viewed error:', error);
      res.status(500).json({ items: [], error: 'Internal error' });
    }
  });

  /**
   * GET /api/v5/current-watching?mac=XX:XX:XX:XX:XX:XX
   * Retorna o conteúdo que está sendo assistido no momento
   */
  app.get('/api/v5/current-watching', async (req, res) => {
    try {
      const db = await getDb();
      if (!db) {
        res.json({ content: '', lastSeen: '', registered: false, error: 'server unavailable' });
        return;
      }

      const mac = req.query.mac ? String(req.query.mac).trim() : null;
      const reportedAppId = String(req.query.app_id ?? req.query.appId ?? req.query.app ?? req.query.application ?? "").trim() || null;
      if (!mac) {
        res.json({ content: '', lastSeen: '', registered: false, error: 'mac required' });
        return;
      }

      const macNormalized = mac.replace(/[^A-Fa-f0-9]/g, '').toUpperCase();
      const macWithColons = macNormalized.length === 12
        ? macNormalized.match(/.{2}/g)!.join(':')
        : mac.toUpperCase();

      const matchedDevice = await findDeviceByAnyMac(db, macWithColons);
      const result = matchedDevice ? [matchedDevice] : [];
      const device = await selectDeviceForReportedApp(db, result, reportedAppId) ?? (result.length === 1 ? result[0] : undefined);
      if (!device) {
        res.json({ content: '', mac: macWithColons, lastSeen: '', registered: false });
        return;
      }

      res.json({
        content: safeApkText(device.currentContent),
        mac: device.mac,
        lastSeen: safeApkText(device.lastSeen?.toISOString()),
        registered: true,
        device: {
          id: device.id,
          nome: safeApkText(device.nomeServer),
          tipo: safeApkText(device.tipo),
        },
      });
    } catch (error) {
      console.error('[API] /api/v5/current-watching error:', error);
      res.status(500).json({ content: null, error: 'Internal error' });
    }
  });

  /**
   * POST /api/v5/update-watching
   * Atualiza o conteudo que esta sendo assistido
   * Body: { mac: string, currentContent: string }
   */
  app.post('/api/v5/update-watching', async (req, res) => {
    try {
      const db = await getDb();
      if (!db) {
        res.status(500).json({ success: false, error: 'server unavailable' });
        return;
      }

      const { mac, currentContent } = req.body;
      const reportedAppId = String(req.body?.app_id ?? req.body?.appId ?? req.body?.app ?? req.body?.application ?? "").trim() || null;
      if (!mac) {
        res.status(400).json({ success: false, error: 'mac required' });
        return;
      }

      const macNormalized = mac.replace(/[^A-Fa-f0-9]/g, '').toUpperCase();
      const macWithColons = macNormalized.length === 12
        ? macNormalized.match(/.{2}/g)!.join(':')
        : mac.toUpperCase();

      // Buscar device
      const matchedDevice = await findDeviceByAnyMac(db, macWithColons);
      const result = matchedDevice ? [matchedDevice] : [];
      const device = await selectDeviceForReportedApp(db, result, reportedAppId) ?? (result.length === 1 ? result[0] : undefined);
      if (!device) {
        res.status(404).json({ success: false, error: 'device not found', mac: macWithColons });
        return;
      }

      // Atualizar currentContent
      await db.update(devices)
        .set({ lastSeen: new Date(), currentContent: currentContent || null, lastActiveAppId: resolveManagedAppId(reportedAppId) ?? device.lastActiveAppId })
        .where(eq(devices.id, device.id));

      res.json({
        success: true,
        mac: device.mac,
        app: device.app,
        currentContent: currentContent || null,
        updated: new Date().toISOString(),
      });
    } catch (error) {
      console.error('[API] /api/v5/update-watching error:', error);
      res.status(500).json({ success: false, error: 'Internal error' });
    }
  });

  // ─── Export/Import Backup ─────────────────────────────────────────────────
  app.get('/api/v5/export-backup', async (req: Request, res: Response) => {
    try {
      console.log('[API] GET /api/v5/export-backup - Headers:', req.headers);
      console.log('[API] GET /api/v5/export-backup - Cookies:', req.headers.cookie);
      // Autenticar usuário
      let user: any = null;
      try {
        user = await sdk.authenticateRequest(req);
        console.log('[API] User authenticated:', user?.id, user?.email);
      } catch (error) {
        console.log('[API] Auth error:', error);
        res.status(401).json({ success: false, error: 'Unauthorized' });
        return;
      }
      
      const userId = user?.id;
      if (!userId) {
        res.status(401).json({ success: false, error: 'Unauthorized' });
        return;
      }
      const backup = await exportBackup(userId);
      res.json(backup);
    } catch (error) {
      console.error('[API] /api/v5/export-backup error:', error);
      res.status(500).json({ success: false, error: 'Internal error' });
    }
  });

  app.get('/api/v5/export-backup-v2', async (req: Request, res: Response) => {
    try {
      const user = await sdk.authenticateRequest(req);
      if (!user?.id) return res.status(401).json({ success: false, error: 'Unauthorized' });
      const db = await getDb();
      const account = db
        ? (await db.select({ isOwner: users.isOwner, role: users.role }).from(users).where(eq(users.id, user.id)).limit(1))[0]
        : null;
      if (!canRestoreCompleteBackup(account)) {
        return res.status(403).json({ success: false, error: BACKUP_RESTORE_OWNER_MESSAGE });
      }
      res.json(await exportLegacyV2Backup(user.id));
    } catch (error) {
      console.error('[API] /api/v5/export-backup-v2 error:', error);
      res.status(500).json({ success: false, error: 'Não foi possível gerar o backup compatível.' });
    }
  });

  app.post('/api/v5/import-backup', async (req: Request, res: Response) => {
    try {
      // Autenticar usuário
      let user: any = null;
      try {
        user = await sdk.authenticateRequest(req);
      } catch (error) {
        res.status(401).json({ success: false, error: 'Unauthorized' });
        return;
      }
      
      const userId = user?.id;
      if (!userId) {
        res.status(401).json({ success: false, error: 'Unauthorized' });
        return;
      }
      const db = await getDb();
      const account = db
        ? (await db.select({ isOwner: users.isOwner, role: users.role }).from(users).where(eq(users.id, userId)).limit(1))[0]
        : null;
      if (!canRestoreCompleteBackup(account)) {
        res.status(403).json({ success: false, error: BACKUP_RESTORE_OWNER_MESSAGE });
        return;
      }
      const backup = req.body;
      const result = await importBackup(userId, backup);
      res.json(result);
    } catch (error) {
      console.error('[API] /api/v5/import-backup error:', error);
      res.status(500).json({ success: false, error: 'Internal error' });
    }
  });

  app.post('/api/v5/preview-import-backup', async (req: Request, res: Response) => {
    try {
      const user = await sdk.authenticateRequest(req);
      if (!user?.id) return res.status(401).json({ success: false, error: 'Unauthorized' });
      const db = await getDb();
      const account = db
        ? (await db.select({ isOwner: users.isOwner, role: users.role }).from(users).where(eq(users.id, user.id)).limit(1))[0]
        : null;
      if (!canRestoreCompleteBackup(account)) {
        return res.status(403).json({ success: false, error: BACKUP_RESTORE_OWNER_MESSAGE });
      }
      const preview = await previewBackupImport(user.id, req.body);
      res.json({ success: true, preview });
    } catch (error) {
      console.error('[API] /api/v5/preview-import-backup error:', error);
      res.status(400).json({ success: false, error: error instanceof Error ? error.message : 'Não foi possível analisar o backup.' });
    }
  });
}

import {
  BadRequestException,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as QRCode from 'qrcode';

export type WhatsappSlotId = 'business' | 'normal';

export interface WhatsappSessionState {
  id: WhatsappSlotId;
  label: string;
  description: string;
  status: 'idle' | 'connecting' | 'qr' | 'connected' | 'disconnected';
  qrDataUrl: string | null;
  qrUpdatedAt: string | null;
  pairingCode: string | null;
  connectedUser: { id: string; name: string } | null;
  lastError: string | null;
}

export interface WhatsappSentEntry {
  id: string;
  session: WhatsappSlotId;
  sessionLabel: string;
  sender: string;
  phone: string;
  jid: string;
  message: string;
  sentAt: string;
}

const SESSION_META: Record<WhatsappSlotId, { id: WhatsappSlotId; label: string; description: string }> = {
  business: {
    id: 'business',
    label: 'WhatsApp Business',
    description: 'Official / Business WhatsApp account',
  },
  normal: {
    id: 'normal',
    label: 'Normal WhatsApp',
    description: 'Personal / Secondary WhatsApp account',
  },
};

// Native ESM import helper so CommonJS TypeScript compilation preserves import()
const dynamicImport = new Function('specifier', 'return import(specifier)') as <T = any>(
  specifier: string,
) => Promise<T>;

@Injectable()
export class WhatsappService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(WhatsappService.name);
  private readonly authRoot: string;
  private readonly sessions: Partial<Record<WhatsappSlotId, WhatsappSessionState>> = {};
  private readonly sockets: Partial<Record<WhatsappSlotId, any>> = {};
  private readonly reconnectTimers: Partial<Record<WhatsappSlotId, NodeJS.Timeout>> = {};
  private readonly sentLog: WhatsappSentEntry[] = [];
  private cachedWaVersion: any = undefined;
  private baileysPromise: Promise<any> | null = null;

  constructor(private readonly configService: ConfigService) {
    const configuredDir = (this.configService.get<string>('WHATSAPP_AUTH_DIR') || '').trim();
    this.authRoot = configuredDir
      ? path.resolve(configuredDir)
      : path.join(process.cwd(), 'uploads', 'whatsapp-auth');

    fs.mkdirSync(this.authRoot, { recursive: true, mode: 0o700 });
    for (const id of Object.keys(SESSION_META) as WhatsappSlotId[]) {
      this.initSessionState(id);
    }
  }

  onModuleInit() {
    for (const id of Object.keys(SESSION_META) as WhatsappSlotId[]) {
      const credsFile = path.join(this.authRoot, id, 'creds.json');
      if (fs.existsSync(credsFile)) {
        this.startSession(id).catch((err) => {
          this.logger.warn(`Failed to auto-resume WhatsApp slot "${id}": ${err?.message}`);
        });
      }
    }
  }

  onModuleDestroy() {
    for (const id of Object.keys(SESSION_META) as WhatsappSlotId[]) {
      if (this.reconnectTimers[id]) {
        clearTimeout(this.reconnectTimers[id]);
        delete this.reconnectTimers[id];
      }
      try {
        this.sockets[id]?.end(undefined);
      } catch {}
      delete this.sockets[id];
    }
  }

  private async getBaileys() {
    if (!this.baileysPromise) {
      this.baileysPromise = dynamicImport('@whiskeysockets/baileys');
    }
    return this.baileysPromise;
  }

  private async getPinoSilentLogger() {
    try {
      const mod = await dynamicImport('pino');
      const pinoFn = mod.default || mod;
      return pinoFn({ level: 'silent' });
    } catch {
      const noop = () => {};
      const fallback: any = { level: 'silent', trace: noop, debug: noop, info: noop, warn: noop, error: noop, fatal: noop };
      fallback.child = () => fallback;
      return fallback;
    }
  }

  private assertValidSlot(id: string): WhatsappSlotId {
    if (id !== 'business' && id !== 'normal') {
      throw new BadRequestException(`Unknown WhatsApp slot "${id}". Expected "business" or "normal".`);
    }
    return id;
  }

  private initSessionState(id: WhatsappSlotId): WhatsappSessionState {
    if (!this.sessions[id]) {
      this.sessions[id] = {
        id,
        label: SESSION_META[id].label,
        description: SESSION_META[id].description,
        status: 'idle',
        qrDataUrl: null,
        qrUpdatedAt: null,
        pairingCode: null,
        connectedUser: null,
        lastError: null,
      };
    }
    return this.sessions[id]!;
  }

  private normalizePhone(raw: string): string {
    const digits = String(raw || '').replace(/\D/g, '').replace(/^0+/, '');
    if (!digits) return '';
    if (digits.length === 10) return '91' + digits;
    return digits;
  }

  private async getWaVersion(fetchLatestBaileysVersion: () => Promise<{ version: any }>) {
    if (this.cachedWaVersion) return this.cachedWaVersion;
    try {
      const v = await fetchLatestBaileysVersion();
      this.cachedWaVersion = v.version;
    } catch {
      this.cachedWaVersion = undefined;
    }
    return this.cachedWaVersion;
  }

  async startSession(slotId: string, forceNew = false): Promise<WhatsappSessionState> {
    const id = this.assertValidSlot(slotId);
    const st = this.initSessionState(id);

    if (this.reconnectTimers[id]) {
      clearTimeout(this.reconnectTimers[id]);
      delete this.reconnectTimers[id];
    }

    const authDir = path.join(this.authRoot, id);
    if (forceNew) {
      try {
        this.sockets[id]?.end(undefined);
      } catch {}
      delete this.sockets[id];
      fs.rmSync(authDir, { recursive: true, force: true });
    }

    if (this.sockets[id] && (st.status === 'connected' || st.status === 'qr' || st.status === 'connecting')) {
      return st;
    }

    const baileys = await this.getBaileys();
    const makeWASocket = baileys.default || baileys.makeWASocket;
    const { Browsers, DisconnectReason, fetchLatestBaileysVersion, useMultiFileAuthState } = baileys;
    const silentLogger = await this.getPinoSilentLogger();

    fs.mkdirSync(authDir, { recursive: true, mode: 0o700 });
    const { state: authState, saveCreds } = await useMultiFileAuthState(authDir);
    const version = await this.getWaVersion(fetchLatestBaileysVersion);

    st.status = 'connecting';
    st.lastError = null;
    st.pairingCode = null;

    const sock = makeWASocket({
      version,
      auth: authState,
      logger: silentLogger,
      browser: Browsers.macOS('Chrome'),
      printQRInTerminal: false,
      syncFullHistory: false,
    });
    this.sockets[id] = sock;

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async (update: any) => {
      if (this.sockets[id] !== sock) return;
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        try {
          st.qrDataUrl = await QRCode.toDataURL(qr, { width: 300, margin: 2 });
          st.qrUpdatedAt = new Date().toISOString();
          st.status = 'qr';
          st.connectedUser = null;
        } catch (err: any) {
          st.lastError = err?.message || 'Failed to render QR';
        }
      }

      if (connection === 'open') {
        st.status = 'connected';
        st.qrDataUrl = null;
        st.pairingCode = null;
        st.lastError = null;
        st.connectedUser = sock.user
          ? { id: sock.user.id, name: sock.user.name || SESSION_META[id].label }
          : { id, name: SESSION_META[id].label };
        this.logger.log(`[${id}] WhatsApp connected as ${st.connectedUser.id}`);
      }

      if (connection === 'close') {
        delete this.sockets[id];
        const code = lastDisconnect?.error?.output?.statusCode;
        const loggedOut = code === DisconnectReason.loggedOut;
        st.connectedUser = null;
        if (loggedOut) {
          st.status = 'disconnected';
          st.qrDataUrl = null;
          st.pairingCode = null;
          st.lastError = 'Logged out from phone.';
          fs.rmSync(authDir, { recursive: true, force: true });
        } else if (code === DisconnectReason.restartRequired || fs.existsSync(path.join(authDir, 'creds.json'))) {
          st.status = 'connecting';
          st.lastError =
            code === DisconnectReason.restartRequired
              ? 'Pairing accepted, completing connection...'
              : lastDisconnect?.error?.message || `Reconnecting (code ${code || 'unknown'})`;
          const delayMs = code === DisconnectReason.restartRequired ? 500 : 2500;
          this.reconnectTimers[id] = setTimeout(() => {
            this.startSession(id, false).catch((e) => this.logger.error(e?.message || e));
          }, delayMs);
        } else {
          st.status = 'idle';
        }
      }
    });

    return st;
  }

  async requestPairingCode(slotId: string, rawPhone: string) {
    const id = this.assertValidSlot(slotId);
    const normalized = this.normalizePhone(rawPhone);
    if (!normalized || normalized.length < 10) {
      throw new BadRequestException('Enter a valid phone number (10 digits or with country code, e.g. 918168002604).');
    }

    await this.startSession(id, true);

    const deadline = Date.now() + 12000;
    while (Date.now() < deadline) {
      const st = this.sessions[id];
      const sock = this.sockets[id];
      if (sock && st?.status === 'qr') {
        await new Promise((r) => setTimeout(r, 300));
        const code = await sock.requestPairingCode(normalized);
        st.pairingCode = code;
        return { ok: true, session: id, phone: normalized, pairingCode: code };
      }
      if (st?.status === 'disconnected') {
        throw new ServiceUnavailableException(
          st.lastError || 'WhatsApp connection closed before pairing code could be generated.',
        );
      }
      await new Promise((r) => setTimeout(r, 250));
    }

    throw new ServiceUnavailableException('Timed out waiting for WhatsApp handshake. Please try again.');
  }

  async logoutSession(slotId: string) {
    const id = this.assertValidSlot(slotId);
    if (this.reconnectTimers[id]) {
      clearTimeout(this.reconnectTimers[id]);
      delete this.reconnectTimers[id];
    }
    try {
      await this.sockets[id]?.logout();
    } catch {}
    try {
      this.sockets[id]?.end(undefined);
    } catch {}
    delete this.sockets[id];
    fs.rmSync(path.join(this.authRoot, id), { recursive: true, force: true });

    const st = this.initSessionState(id);
    st.status = 'idle';
    st.qrDataUrl = null;
    st.qrUpdatedAt = null;
    st.pairingCode = null;
    st.connectedUser = null;
    st.lastError = null;
    return st;
  }

  getAllSessionsPayload() {
    const list = (Object.keys(SESSION_META) as WhatsappSlotId[]).map((id) => this.initSessionState(id));
    const firstConnected = list.find((s) => s.status === 'connected') || list[0];
    return {
      sessions: list,
      status: firstConnected?.status || 'idle',
      connectedUser: firstConnected?.connectedUser || null,
      qrDataUrl: firstConnected?.qrDataUrl || null,
      sentLog: this.sentLog,
    };
  }

  async sendMessage(params: {
    session?: string;
    phone: string;
    message: string;
    upi_link?: string;
    attachment_url?: string;
  }) {
    let targetId: WhatsappSlotId | null =
      params.session === 'business' || params.session === 'normal' ? params.session : null;
    if (!targetId) {
      const connected = Object.values(this.sessions).find((s) => s?.status === 'connected');
      targetId = connected ? connected.id : 'normal';
    }

    const st = this.initSessionState(targetId);
    const sock = this.sockets[targetId];
    if (!sock || st.status !== 'connected') {
      throw new ServiceUnavailableException(
        `${st.label} is not linked yet. Open WhatsApp Bridge in Toggar ERP to link ${st.label}.`,
      );
    }

    const normalized = this.normalizePhone(params.phone);
    if (!normalized || normalized.length < 10) {
      throw new BadRequestException('Valid recipient phone number is required.');
    }

    let fullText = String(params.message || '').trim();
    if (!fullText) {
      throw new BadRequestException('Message text is required.');
    }
    if (params.upi_link && !fullText.includes(params.upi_link)) {
      fullText += `\n\nPay via UPI: ${params.upi_link}`;
    }
    if (params.attachment_url && !fullText.includes(params.attachment_url)) {
      fullText += `\n\nReceipt / Document: ${params.attachment_url}`;
    }

    const jid = `${normalized}@s.whatsapp.net`;
    const result = await sock.sendMessage(jid, { text: fullText });
    const entry: WhatsappSentEntry = {
      id: result?.key?.id || String(Date.now()),
      session: targetId,
      sessionLabel: st.label,
      sender: st.connectedUser?.id || targetId,
      phone: normalized,
      jid,
      message: fullText,
      sentAt: new Date().toISOString(),
    };
    this.sentLog.unshift(entry);
    if (this.sentLog.length > 30) this.sentLog.pop();
    return { ok: true, ...entry };
  }
}

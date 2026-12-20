import { createHmac, timingSafeEqual } from "node:crypto";

export interface WhatsappTemplateMessage {
  clinicId: string;
  patientId: string | null;
  phone: string;
  senderId?: string | null;
  templateName: string;
  language: string;
  parameters: Record<string, string>;
  parameterOrder?: string[];
  buttons?: Array<{ action: string; contextId: string }>;
  context: Record<string, string | null>;
}

export interface WhatsappSendResult {
  status: "queued" | "sent" | "failed";
  provider: string;
  providerMessageId: string | null;
  error: string | null;
  retryable?: boolean;
}

export interface WhatsappProvider {
  readonly name: string;
  sendTemplate(message: WhatsappTemplateMessage): Promise<WhatsappSendResult>;
}

export class DisabledWhatsappProvider implements WhatsappProvider {
  readonly name = "disabled";
  async sendTemplate(_message: WhatsappTemplateMessage): Promise<WhatsappSendResult> {
    return {
      status: "queued",
      provider: this.name,
      providerMessageId: null,
      error: "WhatsApp provider is not configured yet",
      retryable: false,
    };
  }
}

interface FetchResponseLike {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}

type FetchLike = (
  input: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: string;
  },
) => Promise<FetchResponseLike>;

export interface MetaWhatsappConfig {
  accessToken?: string;
  graphApiVersion?: string;
  fetchFn?: FetchLike;
}

export function buildMetaTemplatePayload(message: WhatsappTemplateMessage) {
  const order = message.parameterOrder ?? Object.keys(message.parameters);
  const components: any[] = [];
  if (order.length) {
    components.push({
      type: "body",
      parameters: order.map((key) => ({ type: "text", text: String(message.parameters[key] ?? "") })),
    });
  }
  (message.buttons ?? []).forEach((button, index) => {
    components.push({
      type: "button",
      sub_type: "quick_reply",
      index: String(index),
      parameters: [
        { type: "payload", payload: `recovery:${button.action}:${button.contextId}` },
      ],
    });
  });
  return {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to: message.phone,
    type: "template",
    template: {
      name: message.templateName,
      language: { code: message.language === "en" ? "en_US" : "ar_EG" },
      ...(components.length ? { components } : {}),
    },
  };
}

export class MetaWhatsappProvider implements WhatsappProvider {
  readonly name = "meta";
  private readonly accessToken?: string;
  private readonly graphApiVersion: string;
  private readonly fetchFn: FetchLike;

  constructor(config: MetaWhatsappConfig = {}) {
    this.accessToken = config.accessToken ?? process.env.WHATSAPP_ACCESS_TOKEN;
    this.graphApiVersion =
      config.graphApiVersion ?? process.env.WHATSAPP_GRAPH_API_VERSION ?? "v22.0";
    this.fetchFn = config.fetchFn ?? (fetch as unknown as FetchLike);
  }

  async sendTemplate(message: WhatsappTemplateMessage): Promise<WhatsappSendResult> {
    if (!this.accessToken || !message.senderId) {
      return {
        status: "failed",
        provider: this.name,
        providerMessageId: null,
        error: "Meta WhatsApp access token or clinic phone-number ID is not configured",
        retryable: false,
      };
    }
    try {
      const response = await this.fetchFn(
        `https://graph.facebook.com/${this.graphApiVersion}/${encodeURIComponent(message.senderId)}/messages`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${this.accessToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(buildMetaTemplatePayload(message)),
        },
      );
      const body: any = await response.json().catch(() => ({}));
      if (!response.ok) {
        const error = body?.error;
        return {
          status: "failed",
          provider: this.name,
          providerMessageId: null,
          error: String(error?.message ?? `Meta WhatsApp request failed (${response.status})`),
          retryable: response.status === 429 || response.status >= 500,
        };
      }
      return {
        status: "sent",
        provider: this.name,
        providerMessageId: body?.messages?.[0]?.id ?? null,
        error: null,
        retryable: false,
      };
    } catch (error: any) {
      return {
        status: "failed",
        provider: this.name,
        providerMessageId: null,
        error: String(error?.message ?? "Meta WhatsApp network error"),
        retryable: true,
      };
    }
  }
}

export function getWhatsappProvider(providerName?: string | null): WhatsappProvider {
  if (providerName === "meta" && process.env.WHATSAPP_PROVIDER === "meta") {
    return new MetaWhatsappProvider();
  }
  return new DisabledWhatsappProvider();
}

export interface NormalizedMetaWebhookEvent {
  kind: "message" | "status";
  phoneNumberId: string | null;
  providerMessageId: string;
  fromPhone: string | null;
  actionPayload: string | null;
  text: string | null;
  status: string | null;
  raw: Record<string, unknown>;
}

export function parseMetaWhatsappWebhook(payload: any): NormalizedMetaWebhookEvent[] {
  const events: NormalizedMetaWebhookEvent[] = [];
  for (const entry of payload?.entry ?? []) {
    for (const change of entry?.changes ?? []) {
      const value = change?.value ?? {};
      const phoneNumberId = value?.metadata?.phone_number_id ?? null;
      for (const message of value?.messages ?? []) {
        events.push({
          kind: "message",
          phoneNumberId,
          providerMessageId: String(message.id ?? ""),
          fromPhone: message.from ?? null,
          actionPayload:
            message.button?.payload ??
            message.interactive?.button_reply?.id ??
            message.interactive?.list_reply?.id ??
            null,
          text:
            message.text?.body ??
            message.button?.text ??
            message.interactive?.button_reply?.title ??
            null,
          status: null,
          raw: message,
        });
      }
      for (const status of value?.statuses ?? []) {
        events.push({
          kind: "status",
          phoneNumberId,
          providerMessageId: String(status.id ?? ""),
          fromPhone: status.recipient_id ?? null,
          actionPayload: null,
          text: null,
          status: status.status ?? null,
          raw: status,
        });
      }
    }
  }
  return events.filter((event) => event.providerMessageId);
}

function safeEqual(provided: string, expected: string): boolean {
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function verifyWebhookSecret(
  provided: string | string[] | undefined,
  expected = process.env.WHATSAPP_WEBHOOK_SECRET,
): boolean {
  if (!expected) return false;
  const value = Array.isArray(provided) ? provided[0] : provided;
  return !!value && safeEqual(value, expected);
}

export function verifyMetaWebhookChallenge(query: Record<string, unknown>): string | null {
  const expected = process.env.WHATSAPP_VERIFY_TOKEN;
  if (!expected) return null;
  if (query["hub.mode"] !== "subscribe") return null;
  const token = String(query["hub.verify_token"] ?? "");
  return safeEqual(token, expected) ? String(query["hub.challenge"] ?? "") : null;
}

export function verifyWebhookSignature(
  rawBody: string,
  signature: string | string[] | undefined,
  secret = process.env.WHATSAPP_APP_SECRET ?? process.env.WHATSAPP_WEBHOOK_SECRET,
): boolean {
  if (!secret) return false;
  const value = Array.isArray(signature) ? signature[0] : signature;
  if (!value) return false;
  const normalized = value.replace(/^sha256=/, "");
  const expected = createHmac("sha256", secret).update(rawBody).digest("hex");
  return safeEqual(normalized, expected);
}

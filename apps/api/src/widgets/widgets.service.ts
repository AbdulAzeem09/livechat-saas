import { createHash, randomBytes } from "node:crypto";
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import {
  ChatWidget,
  Conversation,
  ConversationPriority,
  ConversationSource,
  ConversationStatus,
  Message,
  MessageStatus,
  MessageType,
  MessageVisibility,
  ParticipantType,
  Prisma,
  VisitorSession
} from "@prisma/client";
import { AutomationService } from "../automation/automation.service";
import { CampaignsService } from "../campaigns/campaigns.service";
import { safeFetch } from "../common/network/safe-fetch";
import { ConversationsGateway } from "../conversations/conversations.gateway";
import { EntitlementsService } from "../billing/entitlements.service";
import { maskCardNumbers } from "../common/text/mask-sensitive";
import { ContactsService } from "../contacts/contacts.service";
import { NotificationsService } from "../notifications/notifications.service";
import { SchedulesService } from "../schedules/schedules.service";
import { ConversationsService } from "../conversations/conversations.service";
import type { ConversationDto, MessageDto } from "../conversations/dto/conversation-response.dto";
import { IntegrationsService } from "../integrations/integrations.service";
import { MailService } from "../mail/mail.service";
import { IntegrationHubService } from "../apps/integration-hub.service";
import { AgentProfilesService } from "./agent-profiles.service";
import { PrismaService } from "../prisma/prisma.service";
import { FileStorageService, type UploadedFileLike } from "../storage/file-storage.service";
import type { CreateWidgetConversationDto } from "./dto/create-widget-conversation.dto";
import type { RateWidgetDto } from "./dto/rate-widget.dto";
import type { RecordSaleDto } from "./dto/record-sale.dto";
import type { SendWidgetMessageDto } from "./dto/send-widget-message.dto";
import type { StartWidgetSessionDto } from "./dto/start-widget-session.dto";
import type { FormFieldDto, MenuOptionDto, UpdateWidgetDto } from "./dto/update-widget.dto";
import type { MenuReplyDto } from "./dto/menu-reply.dto";
import type {
  PublicWidgetConfigDto,
  WidgetConversationResponseDto,
  WidgetInstallDto,
  WidgetSessionDto
} from "./dto/widget-response.dto";

export interface WidgetRequestMetadata {
  ipAddress: string | undefined;
  userAgent: string | undefined;
  origin: string | undefined;
}

@Injectable()
export class WidgetsService {
  private readonly logger = new Logger(WidgetsService.name);

  constructor(
    private readonly automation: AutomationService,
    private readonly campaigns: CampaignsService,
    private readonly config: ConfigService,
    private readonly gateway: ConversationsGateway,
    private readonly conversations: ConversationsService,
    private readonly contacts: ContactsService,
    private readonly notifications: NotificationsService,
    private readonly entitlements: EntitlementsService,
    private readonly schedules: SchedulesService,
    private readonly integrations: IntegrationsService,
    private readonly mail: MailService,
    private readonly prisma: PrismaService,
    private readonly fileStorage: FileStorageService,
    private readonly integrationHub: IntegrationHubService,
    private readonly agentProfiles: AgentProfilesService
  ) {}

  async getDefaultInstall(organizationId: string): Promise<WidgetInstallDto> {
    const widget = await this.ensureDefaultWidget(organizationId);

    return this.mapInstall(widget);
  }

  /** Every widget in the workspace — one per website or brand. */
  async listInstalls(organizationId: string): Promise<WidgetInstallDto[]> {
    await this.ensureDefaultWidget(organizationId);

    const widgets = await this.prisma.chatWidget.findMany({
      where: { organizationId, isEnabled: true },
      orderBy: { createdAt: "asc" }
    });

    return widgets.map((widget) => this.mapInstall(widget));
  }

  async getInstall(organizationId: string, widgetId: string): Promise<WidgetInstallDto> {
    return this.mapInstall(await this.getOwnedWidget(organizationId, widgetId));
  }

  /** Add another widget; it starts from the same defaults as the first one. */
  async createWidget(organizationId: string, name: string): Promise<WidgetInstallDto> {
    const trimmed = name.trim();

    if (!trimmed) {
      throw new BadRequestException("Give the widget a name, for example your website's name");
    }

    const widget = await this.prisma.chatWidget.create({
      data: {
        organizationId,
        name: trimmed.slice(0, 120),
        publicKey: this.generateWidgetKey(),
        secretHash: this.hashToken(this.generateWidgetSecret()),
        welcomeMessage: "Hi there. How can we help?",
        offlineMessage: "Leave a message and the team will reply soon.",
        theme: { accentColor: "#0067FF", position: "right" }
      }
    });

    return this.mapInstall(widget);
  }

  async updateWidget(
    organizationId: string,
    widgetId: string,
    dto: UpdateWidgetDto
  ): Promise<WidgetInstallDto> {
    const widget = await this.getOwnedWidget(organizationId, widgetId);

    return this.applyWidgetUpdate(widget, dto);
  }

  /**
   * Remove a widget. The workspace always keeps at least one, and past chats stay in the
   * archive (the database clears their widget link rather than deleting them).
   */
  async deleteWidget(organizationId: string, widgetId: string): Promise<{ success: true }> {
    const widget = await this.getOwnedWidget(organizationId, widgetId);
    const remaining = await this.prisma.chatWidget.count({
      where: { organizationId, isEnabled: true, id: { not: widget.id } }
    });

    if (remaining === 0) {
      throw new BadRequestException("This is your only widget — add another one before removing it.");
    }

    await this.prisma.chatWidget.delete({ where: { id: widget.id } });

    return { success: true };
  }

  private async getOwnedWidget(organizationId: string, widgetId: string): Promise<ChatWidget> {
    const widget = await this.prisma.chatWidget.findFirst({
      where: { id: widgetId, organizationId, isEnabled: true }
    });

    if (!widget) {
      throw new NotFoundException("Widget not found");
    }

    return widget;
  }

  async updateDefaultWidget(
    organizationId: string,
    dto: UpdateWidgetDto
  ): Promise<WidgetInstallDto> {
    return this.applyWidgetUpdate(await this.ensureDefaultWidget(organizationId), dto);
  }

  private async applyWidgetUpdate(
    widget: ChatWidget,
    dto: UpdateWidgetDto
  ): Promise<WidgetInstallDto> {
    const currentTheme =
      widget.theme && typeof widget.theme === "object" && !Array.isArray(widget.theme)
        ? (widget.theme as Record<string, unknown>)
        : {};

    const theme = {
      ...currentTheme,
      ...(dto.accentColor !== undefined ? { accentColor: dto.accentColor } : {}),
      ...(dto.position !== undefined ? { position: dto.position } : {}),
      ...(dto.preChatEnabled !== undefined ? { preChatEnabled: dto.preChatEnabled } : {}),
      ...(dto.gtmContainerId !== undefined ? { gtmContainerId: dto.gtmContainerId } : {}),
      ...(dto.language !== undefined ? { language: dto.language } : {}),
      ...(dto.highContrast !== undefined ? { highContrast: dto.highContrast } : {}),
      ...(dto.largeText !== undefined ? { largeText: dto.largeText } : {}),
      ...(dto.cookieConsent !== undefined ? { cookieConsent: dto.cookieConsent } : {}),
      ...(dto.hidePoweredBy !== undefined ? { hidePoweredBy: dto.hidePoweredBy } : {}),
      ...(dto.poweredByText !== undefined ? { poweredByText: dto.poweredByText.trim() } : {}),
      ...(dto.logoUrl !== undefined ? { logoUrl: dto.logoUrl.trim() } : {}),
      ...(dto.emailForwardTo !== undefined ? { emailForwardTo: dto.emailForwardTo.trim() } : {}),
      ...(dto.emailForwardEnabled !== undefined ? { emailForwardEnabled: dto.emailForwardEnabled } : {}),
      ...(dto.workingHoursEnabled !== undefined ? { workingHoursEnabled: dto.workingHoursEnabled } : {}),
      ...(dto.workingHours !== undefined ? { workingHours: dto.workingHours } : {}),
      ...(dto.eyeCatcher !== undefined ? { eyeCatcher: dto.eyeCatcher.trim() } : {}),
      ...(dto.eyeCatcherEnabled !== undefined ? { eyeCatcherEnabled: dto.eyeCatcherEnabled } : {}),
      ...(dto.eyeCatcherTheme !== undefined
        ? { eyeCatcherTheme: this.normalizeEyeCatcherTheme(dto.eyeCatcherTheme) }
        : {}),
      ...(dto.slackWebhookUrl !== undefined ? { slackWebhookUrl: dto.slackWebhookUrl.trim() } : {}),
      ...(dto.preChatFields !== undefined
        ? { preChatFields: this.normalizeFormFields(dto.preChatFields) }
        : {}),
      ...(dto.postChatEnabled !== undefined ? { postChatEnabled: dto.postChatEnabled } : {}),
      ...(dto.postChatMessage !== undefined ? { postChatMessage: dto.postChatMessage.trim() } : {}),
      ...(dto.bannedIps !== undefined
        ? {
            bannedIps: dto.bannedIps
              .map((ip) => ip.trim().toLowerCase())
              .filter((ip) => ip.length > 0)
              .slice(0, 200)
          }
        : {}),
      ...(dto.inactivityEnabled !== undefined ? { inactivityEnabled: dto.inactivityEnabled } : {}),
      ...(dto.inactivityMessage !== undefined ? { inactivityMessage: dto.inactivityMessage.trim() } : {}),
      ...(dto.inactivitySeconds !== undefined ? { inactivitySeconds: dto.inactivitySeconds } : {}),
      ...(dto.menuOptions !== undefined
        ? { menuOptions: this.normalizeMenuOptions(dto.menuOptions) }
        : {})
    };

    const updated = await this.prisma.chatWidget.update({
      where: { id: widget.id },
      data: {
        ...(dto.name !== undefined ? { name: dto.name } : {}),
        ...(dto.welcomeMessage !== undefined ? { welcomeMessage: dto.welcomeMessage } : {}),
        ...(dto.offlineMessage !== undefined ? { offlineMessage: dto.offlineMessage } : {}),
        ...(dto.allowedDomains !== undefined
          ? {
              allowedDomains: dto.allowedDomains
                .map((domain) => domain.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, ""))
                .filter((domain) => domain.length > 0)
            }
          : {}),
        theme: theme as Prisma.InputJsonValue
      }
    });

    return this.mapInstall(updated);
  }

  async getPublicConfig(
    publicKey: string,
    metadata: WidgetRequestMetadata
  ): Promise<PublicWidgetConfigDto> {
    const widget = await this.getPublicWidget(publicKey);

    this.assertDomainAllowed(widget, metadata.origin);
    this.assertNotBanned(widget, metadata.ipAddress);
    return this.mapPublicConfig(widget);
  }

  async startSession(
    publicKey: string,
    dto: StartWidgetSessionDto,
    metadata: WidgetRequestMetadata
  ): Promise<WidgetSessionDto> {
    const widget = await this.getPublicWidget(publicKey);

    this.assertDomainAllowed(widget, metadata.origin);
    this.assertNotBanned(widget, metadata.ipAddress);
    // Trial over / payment failed: the widget stops taking chats (the dashboard stays open).
    await this.entitlements.assertActive(widget.organizationId);

    const externalId = this.normalizeExternalId(dto.visitorExternalId);
    const visitor = await this.prisma.visitor.upsert({
      where: {
        organizationId_externalId: {
          organizationId: widget.organizationId,
          externalId
        }
      },
      create: {
        organizationId: widget.organizationId,
        externalId,
        ...(metadata.ipAddress ? { lastIp: metadata.ipAddress } : {}),
        ...(metadata.userAgent ? { userAgent: metadata.userAgent } : {}),
        lastSeenAt: new Date(),
        attributes: this.toJsonInput(dto.metadata)
      },
      update: {
        ...(metadata.ipAddress ? { lastIp: metadata.ipAddress } : {}),
        ...(metadata.userAgent ? { userAgent: metadata.userAgent } : {}),
        lastSeenAt: new Date(),
        attributes: this.toJsonInput(dto.metadata)
      }
    });
    const session = await this.prisma.visitorSession.create({
      data: {
        organizationId: widget.organizationId,
        visitorId: visitor.id,
        widgetId: widget.id,
        sessionToken: this.generateSessionToken(),
        ...(metadata.ipAddress ? { ipAddress: metadata.ipAddress } : {}),
        ...(metadata.userAgent ? { userAgent: metadata.userAgent } : {}),
        ...(dto.referrer ? { referrer: dto.referrer } : {}),
        ...(dto.pageUrl ? { landingPage: dto.pageUrl } : {}),
        metadata: this.toJsonInput(dto.metadata)
      }
    });

    // Resolve the visitor's country/state/city from their IP in the background
    // (skips localhost/private IPs, which have no gelocation).
    void this.resolveSessionGeo(session.id, metadata.ipAddress);

    if (dto.pageUrl) {
      await this.prisma.visitorPageView.create({
        data: {
          organizationId: widget.organizationId,
          visitorId: visitor.id,
          sessionId: session.id,
          url: dto.pageUrl,
          ...(dto.pageTitle ? { title: dto.pageTitle } : {}),
          ...(dto.referrer ? { referrer: dto.referrer } : {})
        }
      });
      this.trackGoals(widget.organizationId, visitor.id, dto.pageUrl);
    }

    // Tell the agents straight away. Geo is still resolving in the background, so this first
    // picture is thin — the Traffic screen fills in country and city on its next refresh.
    this.gateway.emitVisitorArrived(widget.organizationId, {
      id: visitor.id,
      name: visitor.name,
      email: visitor.email,
      firstSeenAt: visitor.firstSeenAt,
      lastSeenAt: visitor.lastSeenAt,
      sessionStartedAt: session.startedAt,
      currentPage: dto.pageUrl ?? null,
      currentPageTitle: dto.pageTitle ?? null,
      landingPage: session.landingPage,
      referrer: session.referrer,
      country: null,
      state: null,
      city: null,
      isp: null,
      network: null,
      ip: visitor.lastIp ?? session.ipAddress,
      activity: "Browsing",
      chattingWithAgentId: null,
      pageViewCount: dto.pageUrl ? 1 : 0,
      activeConversationId: null
    });

    return {
      sessionToken: session.sessionToken,
      visitorId: visitor.id,
      widget: this.mapPublicConfig(widget)
    };
  }

  async createConversation(
    publicKey: string,
    dto: CreateWidgetConversationDto,
    metadata: WidgetRequestMetadata
  ): Promise<WidgetConversationResponseDto> {
    const widget = await this.getPublicWidget(publicKey);

    this.assertDomainAllowed(widget, metadata.origin);

    const session = await this.getSessionOrThrow(widget, dto.sessionToken);
    const body = this.safeBody(dto.body);

    if (dto.name || dto.email) {
      await this.prisma.visitor.update({
        where: { id: session.visitorId },
        data: {
          ...(dto.name ? { name: dto.name.trim() } : {}),
          ...(dto.email ? { email: dto.email.trim().toLowerCase() } : {}),
          lastSeenAt: new Date()
        }
      });
    }

    // Auto-routing: assign the new chat to the least-busy online agent (else queue).
    const assignedAgentId = await this.pickAgentForRouting(widget.organizationId);
    // CRM: the pre-chat details create (or update) the customer record behind this chat.
    const contact = await this.contacts
      .linkVisitorToContact({
        organizationId: widget.organizationId,
        visitorId: session.visitorId,
        ...(dto.name ? { name: dto.name } : {}),
        ...(dto.email ? { email: dto.email } : {})
      })
      .catch(() => null);

    const result = await this.prisma.$transaction(async (transaction) => {
      const conversation = await transaction.conversation.create({
        data: {
          organizationId: widget.organizationId,
          visitorId: session.visitorId,
          ...(contact ? { contactId: contact.id } : {}),
          widgetId: widget.id,
          source: ConversationSource.WIDGET,
          status: assignedAgentId ? ConversationStatus.OPEN : ConversationStatus.QUEUED,
          ...(assignedAgentId ? { assignedAgentId } : {}),
          priority: ConversationPriority.NORMAL,
          subject: dto.subject?.trim() || "Website visitor",
          metadata: this.toJsonInput({
            ...dto.metadata,
            visitorPageUrl: session.landingPage,
            visitorReferrer: session.referrer
          })
        }
      });

      await transaction.conversationParticipant.create({
        data: {
          organizationId: widget.organizationId,
          conversationId: conversation.id,
          participantType: ParticipantType.VISITOR,
          visitorId: session.visitorId,
          displayName: dto.name?.trim() || "Website visitor"
        }
      });

      const message = await transaction.message.create({
        data: {
          organizationId: widget.organizationId,
          conversationId: conversation.id,
          senderType: ParticipantType.VISITOR,
          senderVisitorId: session.visitorId,
          type: MessageType.TEXT,
          visibility: MessageVisibility.PUBLIC,
          status: MessageStatus.SENT,
          body,
          metadata: this.toJsonInput(dto.metadata)
        }
      });
      const updatedConversation = await transaction.conversation.update({
        where: { id: conversation.id },
        data: { lastMessageAt: message.createdAt }
      });

      return { conversation: updatedConversation, message };
    });
    const conversation = this.mapConversation(result.conversation, result.message);
    const message = this.mapMessage(result.message);

    this.gateway.emitConversationCreated(conversation);
    this.gateway.emitMessageCreated(message);

    const chatNotification = {
      organizationId: widget.organizationId,
      body: result.message?.body ?? "A visitor started a chat.",
      payload: { conversationId: result.conversation.id }
    };

    if (assignedAgentId) {
      this.notifications.notify({
        ...chatNotification,
        membershipId: assignedAgentId,
        type: "chat.assigned",
        subject: "New chat assigned to you"
      });
    } else {
      // Nobody was online to take it — tell the whole team so the chat isn't missed.
      void this.notifications.notifyOrganization({
        ...chatNotification,
        type: "chat.queued",
        subject: "New chat waiting in the queue"
      });
    }

    await this.automation
      .evaluateAndReply(widget.organizationId, conversation.id, body, { isFirstMessage: true })
      .catch(() => {});

    void this.integrations
      .dispatch(widget.organizationId, "conversation.created", {
        conversationId: conversation.id,
        visitorId: conversation.visitorId,
        subject: conversation.subject,
        firstMessage: body
      })
      .catch(() => {});

    // Email by HelpDesk: forward the new chat to the configured inbox (no-ops if
    // forwarding is off or SMTP isn't configured).
    void this.forwardChatByEmail(widget, conversation.subject, body, dto).catch(() => {});
    // Slack: post a notification to the configured Incoming Webhook.
    void this.notifySlack(widget, conversation.subject, body, dto).catch(() => {});

    return { conversation, message };
  }

  private async notifySlack(
    widget: ChatWidget,
    subject: string | null,
    body: string,
    dto: CreateWidgetConversationDto
  ): Promise<void> {
    const theme = this.toRecord(widget.theme);
    const url = typeof theme.slackWebhookUrl === "string" ? theme.slackWebhookUrl.trim() : "";
    const who = [dto.name, dto.email].filter(Boolean).join(" · ") || "Website visitor";
    const text = `:speech_balloon: *New chat* on ${widget.name}\n*From:* ${who}\n*Subject:* ${subject ?? "Website chat"}\n> ${body}`;

    // The Slack app (Apps → Slack) carries the webhook for the whole workspace.
    await this.integrationHub.notifySlack(widget.organizationId, text).catch(() => false);

    if (!url) {
      return;
    }
    await safeFetch(url, {
      maxRedirects: 0,
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        text: `:speech_balloon: *New chat* on ${widget.name}\n*From:* ${who}\n*Subject:* ${subject ?? "Website chat"}\n> ${body}`
      })
    });
  }

  private async forwardChatByEmail(
    widget: ChatWidget,
    subject: string | null,
    body: string,
    dto: CreateWidgetConversationDto
  ): Promise<void> {
    const theme = this.toRecord(widget.theme);
    const to = typeof theme.emailForwardTo === "string" ? theme.emailForwardTo.trim() : "";
    if (theme.emailForwardEnabled !== true || !to) {
      return;
    }

    const who = [dto.name, dto.email].filter(Boolean).join(" · ") || "Website visitor";
    await this.mail.send({
      to,
      subject: `New chat: ${subject ?? "Website chat"}`,
      text: `You received a new chat on ${widget.name}.\n\nFrom: ${who}\n\nMessage:\n${body}\n\nReply from your dashboard.`
    });
  }

  async listMessages(
    publicKey: string,
    conversationId: string,
    sessionToken: string | undefined,
    metadata: WidgetRequestMetadata
  ): Promise<MessageDto[]> {
    const widget = await this.getPublicWidget(publicKey);

    this.assertDomainAllowed(widget, metadata.origin);
    await this.ensureVisitorConversationAccess(widget, conversationId, sessionToken);

    const messages = await this.prisma.message.findMany({
      where: {
        organizationId: widget.organizationId,
        conversationId,
        visibility: MessageVisibility.PUBLIC,
        deletedAt: null
      },
      orderBy: { createdAt: "asc" },
      take: 100
    });

    return this.withAgentProfiles(messages.map((message) => this.mapMessage(message)));
  }

  /**
   * Put a name and a face on agent replies. A visitor talking to "Sarah from Support" behaves
   * differently from one talking to a nameless box, and it costs one cached lookup per agent.
   */
  private async withAgentProfiles(messages: MessageDto[]): Promise<MessageDto[]> {
    const membershipIds = messages
      .filter((message) => message.senderType === ParticipantType.AGENT && message.senderMembershipId)
      .map((message) => message.senderMembershipId as string);

    if (!membershipIds.length) {
      return messages;
    }

    const profiles = await this.agentProfiles.forMemberships(membershipIds);

    return messages.map((message) =>
      message.senderMembershipId && profiles.has(message.senderMembershipId)
        ? { ...message, agent: profiles.get(message.senderMembershipId) ?? null }
        : message
    );
  }

  async getConversationStatus(
    publicKey: string,
    conversationId: string,
    sessionToken: string | undefined,
    metadata: WidgetRequestMetadata
  ): Promise<{ id: string; status: string; subject: string | null }> {
    const widget = await this.getPublicWidget(publicKey);

    this.assertDomainAllowed(widget, metadata.origin);
    const conversation = await this.ensureVisitorConversationAccess(
      widget,
      conversationId,
      sessionToken
    );

    return {
      id: conversation.id,
      status: conversation.status,
      subject: conversation.subject
    };
  }

  async rateConversation(
    publicKey: string,
    conversationId: string,
    dto: RateWidgetDto,
    metadata: WidgetRequestMetadata
  ): Promise<{ success: true }> {
    const widget = await this.getPublicWidget(publicKey);

    this.assertDomainAllowed(widget, metadata.origin);
    const conversation = await this.ensureVisitorConversationAccess(
      widget,
      conversationId,
      dto.sessionToken
    );

    const meta = this.toRecord(conversation.metadata);
    await this.prisma.conversation.update({
      where: { id: conversation.id },
      data: {
        metadata: {
          ...meta,
          rating: dto.rating,
          ratingComment: dto.comment ?? "",
          ratedAt: new Date().toISOString()
        } as Prisma.InputJsonValue
      }
    });

    return { success: true };
  }

  /** Record an ecommerce sale attributed to a visitor / conversation. */
  async recordSale(
    publicKey: string,
    dto: RecordSaleDto,
    metadata: WidgetRequestMetadata
  ): Promise<{ success: true }> {
    const widget = await this.getPublicWidget(publicKey);
    this.assertDomainAllowed(widget, metadata.origin);

    const session = await this.getSessionOrThrow(widget, dto.sessionToken);

    // Only attribute a conversation the visitor actually owns.
    let conversationId: string | null = null;
    if (dto.conversationId) {
      const conversation = await this.prisma.conversation.findFirst({
        where: { id: dto.conversationId, organizationId: widget.organizationId }
      });
      if (conversation) {
        conversationId = conversation.id;
      }
    }

    await this.prisma.sale.create({
      data: {
        organizationId: widget.organizationId,
        visitorId: session.visitorId,
        conversationId,
        amountCents: Math.max(0, Math.round(dto.amountCents)),
        currency: (dto.currency ?? "usd").toLowerCase().slice(0, 3),
        ...(dto.reference ? { reference: dto.reference.slice(0, 191) } : {}),
        source: "widget"
      }
    });

    return { success: true };
  }

  /** Chatbot flow: post the configured bot reply for a tapped quick-reply option. */
  async postMenuReply(
    publicKey: string,
    conversationId: string,
    dto: MenuReplyDto,
    metadata: WidgetRequestMetadata
  ): Promise<MessageDto | null> {
    const widget = await this.getPublicWidget(publicKey);
    this.assertDomainAllowed(widget, metadata.origin);
    await this.ensureVisitorConversationAccess(widget, conversationId, dto.sessionToken);

    const option = this.menuOptionsFor(this.toRecord(widget.theme)).find(
      (item) => item.id === dto.optionId
    );
    if (!option) {
      return null;
    }

    const message = await this.prisma.message.create({
      data: {
        organizationId: widget.organizationId,
        conversationId,
        senderType: ParticipantType.SYSTEM,
        type: MessageType.TEXT,
        visibility: MessageVisibility.PUBLIC,
        status: MessageStatus.SENT,
        body: option.reply,
        metadata: { bot: true, menuOptionId: option.id } as Prisma.InputJsonValue
      }
    });
    await this.prisma.conversation.update({
      where: { id: conversationId },
      data: { lastMessageAt: message.createdAt }
    });

    const mapped = this.mapMessage(message);
    this.gateway.emitMessageCreated(mapped);
    return mapped;
  }

  /** The visitor's widget reports that it has shown the agent's messages. */
  async markConversationRead(
    publicKey: string,
    conversationId: string,
    sessionToken: string | undefined,
    metadata: WidgetRequestMetadata
  ): Promise<{ readAt: Date; messageIds: string[] }> {
    const widget = await this.getPublicWidget(publicKey);
    this.assertDomainAllowed(widget, metadata.origin);
    const session = await this.getSessionOrThrow(widget, sessionToken ?? "");
    await this.ensureVisitorConversationAccess(widget, conversationId, sessionToken);

    return this.conversations.markRead(widget.organizationId, conversationId, "VISITOR", {
      visitorId: session.visitorId
    });
  }

  /** A visitor sends a file from the widget (same storage + size limits as agent uploads). */
  async sendVisitorAttachment(
    publicKey: string,
    conversationId: string,
    sessionToken: string | undefined,
    file: UploadedFileLike,
    metadata: WidgetRequestMetadata
  ): Promise<MessageDto> {
    const widget = await this.getPublicWidget(publicKey);
    this.assertDomainAllowed(widget, metadata.origin);
    this.assertNotBanned(widget, metadata.ipAddress);

    if (!file?.size || !file.buffer?.length) {
      throw new BadRequestException("The uploaded file is empty");
    }
    if (!this.visitorUploadsEnabled(widget)) {
      throw new ForbiddenException("File uploads are turned off for this chat");
    }

    const session = await this.getSessionOrThrow(widget, sessionToken ?? "");
    await this.ensureVisitorConversationAccess(widget, conversationId, sessionToken);
    const stored = await this.fileStorage.save(widget.organizationId, file);

    const message = await this.prisma.$transaction(async (transaction) => {
      const created = await transaction.message.create({
        data: {
          organizationId: widget.organizationId,
          conversationId,
          senderType: ParticipantType.VISITOR,
          senderVisitorId: session.visitorId,
          type: MessageType.FILE,
          visibility: MessageVisibility.PUBLIC,
          status: MessageStatus.SENT,
          body: file.originalname,
          metadata: {
            attachment: {
              fileName: file.originalname,
              mimeType: file.mimetype,
              fileSize: file.size,
              url: stored.publicUrl
            }
          } as Prisma.InputJsonValue
        }
      });

      await transaction.messageAttachment.create({
        data: {
          organizationId: widget.organizationId,
          messageId: created.id,
          storageKey: stored.storageKey,
          fileName: file.originalname,
          mimeType: file.mimetype,
          fileSize: BigInt(file.size),
          publicUrl: stored.publicUrl
        }
      });

      await transaction.conversation.update({
        where: { id: conversationId },
        data: { lastMessageAt: created.createdAt }
      });

      return created;
    });

    const mapped = this.mapMessage(message);
    this.gateway.emitMessageCreated(mapped);
    return mapped;
  }

  /** Visitor uploads are on unless the widget's theme switches them off. */
  private visitorUploadsEnabled(widget: ChatWidget): boolean {
    return this.toRecord(widget.theme).visitorUploads !== false;
  }

  async sendMessage(
    publicKey: string,
    conversationId: string,
    dto: SendWidgetMessageDto,
    metadata: WidgetRequestMetadata
  ): Promise<MessageDto> {
    const widget = await this.getPublicWidget(publicKey);

    this.assertDomainAllowed(widget, metadata.origin);

    const session = await this.getSessionOrThrow(widget, dto.sessionToken);
    const conversation = await this.ensureVisitorConversationAccess(
      widget,
      conversationId,
      dto.sessionToken
    );
    const body = this.safeBody(dto.body);

    if (dto.idempotencyKey) {
      const existingMessage = await this.prisma.message.findFirst({
        where: {
          conversationId,
          idempotencyKey: dto.idempotencyKey
        }
      });

      if (existingMessage) {
        return this.mapMessage(existingMessage);
      }
    }

    const result = await this.prisma.$transaction(async (transaction) => {
      const message = await transaction.message.create({
        data: {
          organizationId: widget.organizationId,
          conversationId,
          senderType: ParticipantType.VISITOR,
          senderVisitorId: session.visitorId,
          type: MessageType.TEXT,
          visibility: MessageVisibility.PUBLIC,
          status: MessageStatus.SENT,
          body,
          ...(dto.idempotencyKey ? { idempotencyKey: dto.idempotencyKey } : {}),
          metadata: this.toJsonInput(dto.metadata)
        }
      });
      const updatedConversation = await transaction.conversation.update({
        where: { id: conversation.id },
        data: {
          lastMessageAt: message.createdAt,
          status:
            conversation.status === ConversationStatus.CLOSED ||
            conversation.status === ConversationStatus.RESOLVED
              ? ConversationStatus.OPEN
              : conversation.status
        }
      });

      return { conversation: updatedConversation, message };
    });
    const message = this.mapMessage(result.message);

    this.gateway.emitMessageCreated(message);
    this.gateway.emitConversationUpdated(this.mapConversation(result.conversation, result.message));

    await this.automation
      .evaluateAndReply(widget.organizationId, conversationId, body, { isFirstMessage: false })
      .catch(() => {});

    return message;
  }

  async recordHeartbeat(
    publicKey: string,
    dto: { sessionToken: string; pageUrl?: string; pageTitle?: string },
    metadata: WidgetRequestMetadata
  ): Promise<{ ok: true; activeConversationId: string | null }> {
    const widget = await this.getPublicWidget(publicKey);
    const session = await this.getSessionOrThrow(widget, dto.sessionToken);

    await this.prisma.visitor.update({
      where: { id: session.visitorId },
      data: {
        lastSeenAt: new Date(),
        ...(metadata.ipAddress ? { lastIp: metadata.ipAddress } : {})
      }
    });

    if (dto.pageUrl) {
      const lastPageView = await this.prisma.visitorPageView.findFirst({
        where: { organizationId: widget.organizationId, sessionId: session.id },
        orderBy: { viewedAt: "desc" }
      });

      if (!lastPageView || lastPageView.url !== dto.pageUrl) {
        await this.prisma.visitorPageView.create({
          data: {
            organizationId: widget.organizationId,
            visitorId: session.visitorId,
            sessionId: session.id,
            url: dto.pageUrl,
            ...(dto.pageTitle ? { title: dto.pageTitle } : {})
          }
        });
        this.trackGoals(widget.organizationId, session.visitorId, dto.pageUrl);
      }
    }

    // An agent may have opened a proactive chat with this visitor since their last heartbeat —
    // this is the fallback for when the real-time push missed them (page reload, dropped
    // socket). It costs one indexed lookup on every heartbeat to never leave a started chat
    // stranded.
    const activeConversation = await this.prisma.conversation.findFirst({
      where: {
        organizationId: widget.organizationId,
        visitorId: session.visitorId,
        status: { in: [ConversationStatus.QUEUED, ConversationStatus.OPEN, ConversationStatus.PENDING] }
      },
      orderBy: { createdAt: "desc" },
      select: { id: true }
    });

    return { ok: true, activeConversationId: activeConversation?.id ?? null };
  }

  async validateVisitorSocket(
    publicKey: string,
    sessionToken: string
  ): Promise<{
    organizationId: string;
    widgetId: string;
    visitorId: string;
    sessionToken: string;
  }> {
    const widget = await this.getPublicWidget(publicKey);
    const session = await this.getSessionOrThrow(widget, sessionToken);

    return {
      organizationId: widget.organizationId,
      widgetId: widget.id,
      visitorId: session.visitorId,
      sessionToken: session.sessionToken
    };
  }

  async ensureVisitorSocketConversationAccess(
    widgetId: string,
    visitorId: string,
    conversationId: string
  ): Promise<{ organizationId: string }> {
    const conversation = await this.prisma.conversation.findFirst({
      where: {
        id: conversationId,
        widgetId,
        visitorId
      }
    });

    if (!conversation) {
      throw new Error("Conversation not found");
    }

    return { organizationId: conversation.organizationId };
  }

  buildWidgetScript(): string {
    return buildWidgetScript();
  }

  private async ensureDefaultWidget(organizationId: string): Promise<ChatWidget> {
    const existingWidget = await this.prisma.chatWidget.findFirst({
      where: {
        organizationId,
        isEnabled: true
      },
      orderBy: { createdAt: "asc" }
    });

    if (existingWidget) {
      return existingWidget;
    }

    return this.prisma.chatWidget.create({
      data: {
        organizationId,
        name: "Website widget",
        publicKey: this.generateWidgetKey(),
        secretHash: this.hashToken(this.generateWidgetSecret()),
        welcomeMessage: "Hi there. How can we help?",
        offlineMessage: "Leave a message and the team will reply soon.",
        theme: {
          accentColor: "#0067FF",
          position: "right"
        }
      }
    });
  }

  private async getPublicWidget(publicKey: string): Promise<ChatWidget> {
    const widget = await this.prisma.chatWidget.findFirst({
      where: {
        publicKey,
        isEnabled: true
      }
    });

    if (!widget) {
      throw new NotFoundException("Widget not found");
    }

    return widget;
  }

  private async getSessionOrThrow(
    widget: ChatWidget,
    sessionToken: string
  ): Promise<VisitorSession> {
    const session = await this.prisma.visitorSession.findFirst({
      where: {
        sessionToken,
        organizationId: widget.organizationId,
        widgetId: widget.id,
        endedAt: null
      }
    });

    if (!session) {
      throw new ForbiddenException("Invalid widget session");
    }

    return session;
  }

  private async ensureVisitorConversationAccess(
    widget: ChatWidget,
    conversationId: string,
    sessionToken: string | undefined
  ): Promise<Conversation> {
    if (!sessionToken) {
      throw new ForbiddenException("Missing widget session");
    }

    const session = await this.getSessionOrThrow(widget, sessionToken);
    const conversation = await this.prisma.conversation.findFirst({
      where: {
        id: conversationId,
        organizationId: widget.organizationId,
        widgetId: widget.id,
        visitorId: session.visitorId
      }
    });

    if (!conversation) {
      throw new NotFoundException("Conversation not found");
    }

    return conversation;
  }

  private isPublicIp(ip: string): boolean {
    const clean = ip.replace(/^::ffff:/, "");
    if (clean === "127.0.0.1" || clean === "::1" || clean === "localhost") {
      return false;
    }
    // Private ranges: 10.x, 192.168.x, 172.16-31.x, and IPv6 unique-local fc/fd.
    if (/^10\./.test(clean) || /^192\.168\./.test(clean)) {
      return false;
    }
    if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(clean)) {
      return false;
    }
    if (/^(fc|fd)/i.test(clean)) {
      return false;
    }
    return true;
  }

  /**
   * Count any goals this page completes, without making the visitor wait for it. Goal
   * tracking is a reporting nicety; a page view must still be recorded and the widget must
   * still answer even if it fails.
   */
  private trackGoals(organizationId: string, visitorId: string, url: string): void {
    void this.campaigns.recordGoalProgress(organizationId, visitorId, url).catch((error) => {
      this.logger.warn(`Goal tracking failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  /**
   * Look up the visitor's geolocation and network type from their IP (free
   * ip-api.com, no key) and store country/region/city, the ISP, and a network
   * label on the session. The free endpoint's `proxy`/`hosting`/`mobile` flags
   * let us tell a VPN/proxy or datacenter IP from a normal home/mobile one — but
   * they only reveal that the *visible* IP is a VPN, never the real IP behind it.
   * Fire-and-forget: never blocks the widget response and silently no-ops for
   * localhost/private IPs or on failure.
   */
  private async resolveSessionGeo(sessionId: string, ip: string | undefined): Promise<void> {
    if (!ip || !this.isPublicIp(ip)) {
      return;
    }

    try {
      const clean = ip.replace(/^::ffff:/, "");
      const response = await fetch(
        `http://ip-api.com/json/${encodeURIComponent(clean)}?fields=status,country,regionName,city,lat,lon,isp,proxy,hosting,mobile`,
        { signal: AbortSignal.timeout(4000) }
      );
      if (!response.ok) {
        return;
      }
      const geo = (await response.json()) as {
        status?: string;
        country?: string;
        regionName?: string;
        city?: string;
        lat?: number;
        lon?: number;
        isp?: string;
        proxy?: boolean;
        hosting?: boolean;
        mobile?: boolean;
      };
      if (geo.status !== "success") {
        return;
      }
      // Collapse the flags into one label, most-suspicious first: a proxy/VPN/Tor
      // exit wins over a datacenter IP, which wins over mobile; otherwise it's a
      // normal residential connection.
      const network = geo.proxy
        ? "vpn"
        : geo.hosting
          ? "hosting"
          : geo.mobile
            ? "mobile"
            : "residential";
      // ISP + network type live in the session's metadata JSON (no dedicated
      // columns), so we merge rather than overwrite the visitor-supplied metadata.
      const existing = await this.prisma.visitorSession.findUnique({
        where: { id: sessionId },
        select: { metadata: true }
      });
      const metadata = this.toRecord(existing?.metadata ?? {});
      await this.prisma.visitorSession.update({
        where: { id: sessionId },
        data: {
          ...(geo.country ? { country: geo.country } : {}),
          ...(geo.regionName ? { region: geo.regionName } : {}),
          ...(geo.city ? { city: geo.city } : {}),
          metadata: {
            ...metadata,
            network,
            ...(geo.isp ? { isp: geo.isp } : {}),
            // Coordinates sit in metadata beside the ISP rather than in columns of their own:
            // they are the same best-effort IP lookup, only precise enough to point a map at
            // the right part of a city, and nothing queries or filters on them.
            ...(typeof geo.lat === "number" && typeof geo.lon === "number"
              ? { latitude: geo.lat, longitude: geo.lon }
              : {})
          }
        }
      });
    } catch {
      // geolocation is best-effort; ignore network/timeout failures
    }
  }

  private assertDomainAllowed(widget: ChatWidget, origin: string | undefined): void {
    if (!widget.allowedDomains.length || !origin) {
      return;
    }

    let hostname = "";

    try {
      hostname = new URL(origin).hostname.toLowerCase();
    } catch {
      throw new ForbiddenException("Widget origin is not allowed");
    }

    const allowed = widget.allowedDomains.some((domain) => {
      const normalizedDomain = domain.trim().toLowerCase();

      return hostname === normalizedDomain || hostname.endsWith(`.${normalizedDomain}`);
    });

    if (!allowed) {
      throw new ForbiddenException("Widget origin is not allowed");
    }
  }

  /** Block banned visitor IPs (exact match or CIDR-free prefix) from starting chats. */
  private assertNotBanned(widget: ChatWidget, ipAddress: string | undefined): void {
    if (!ipAddress) {
      return;
    }
    const banned = this.bannedIpsFor(this.toRecord(widget.theme));
    if (!banned.length) {
      return;
    }
    const ip = ipAddress.trim().toLowerCase();
    const isBanned = banned.some((entry) => {
      // Support a trailing "*" wildcard prefix, otherwise exact match.
      if (entry.endsWith("*")) {
        return ip.startsWith(entry.slice(0, -1));
      }
      return ip === entry;
    });
    if (isBanned) {
      throw new ForbiddenException("Access to chat has been restricted");
    }
  }

  /** Chatbot quick-reply menu options stored on the widget theme. */
  /** Only the looks the widget knows how to draw; anything else falls back to the plain bubble. */
  private normalizeEyeCatcherTheme(value: unknown): string {
    const themes = ["bubble", "card", "banner", "pill", "dark", "avatar"];
    const theme = typeof value === "string" ? value.trim().toLowerCase() : "";

    return themes.includes(theme) ? theme : "bubble";
  }

  private menuOptionsFor(theme: Record<string, unknown>): MenuOptionDto[] {
    if (!Array.isArray(theme.menuOptions)) {
      return [];
    }
    return this.normalizeMenuOptions(theme.menuOptions as unknown[]);
  }

  private normalizeMenuOptions(raw: unknown): MenuOptionDto[] {
    if (!Array.isArray(raw)) {
      return [];
    }
    const seen = new Set<string>();
    const options: MenuOptionDto[] = [];
    for (const entry of raw) {
      if (!entry || typeof entry !== "object") {
        continue;
      }
      const record = entry as Record<string, unknown>;
      const label = typeof record.label === "string" ? record.label.trim().slice(0, 60) : "";
      const reply = typeof record.reply === "string" ? record.reply.trim().slice(0, 600) : "";
      if (!label || !reply) {
        continue;
      }
      let id = typeof record.id === "string" && record.id.trim()
        ? record.id.trim().toLowerCase().replace(/[^a-z0-9_]/g, "_").slice(0, 40)
        : `opt_${options.length + 1}`;
      while (seen.has(id)) {
        id = `${id}_${options.length + 1}`;
      }
      seen.add(id);
      options.push({ id, label, reply });
      if (options.length >= 10) {
        break;
      }
    }
    return options;
  }

  private bannedIpsFor(theme: Record<string, unknown>): string[] {
    if (!Array.isArray(theme.bannedIps)) {
      return [];
    }
    return theme.bannedIps
      .filter((value): value is string => typeof value === "string")
      .map((value) => value.trim().toLowerCase())
      .filter((value) => value.length > 0)
      .slice(0, 200);
  }

  private mapInstall(widget: ChatWidget): WidgetInstallDto {
    const theme = this.toRecord(widget.theme);
    const apiUrl = this.config.getOrThrow<string>("API_URL").replace(/\/$/, "");
    const appUrl = this.config.getOrThrow<string>("APP_URL").replace(/\/$/, "");
    const globalPrefix = this.config.getOrThrow<string>("API_GLOBAL_PREFIX").replace(/^\/|\/$/g, "");
    const scriptUrl = `${apiUrl}/${globalPrefix}/widget.js`;
    const installCode = `<script async src="${scriptUrl}" data-widget-key="${widget.publicKey}"></script>`;
    // Drop this anywhere on the page — a link, a button, an image — and it opens the chat.
    // The widget keeps data-livechat-status on it so the site can style closed hours.
    const chatButtonCode = `<button data-livechat-button>Chat with us</button>`;

    return {
      id: widget.id,
      publicKey: widget.publicKey,
      name: widget.name,
      scriptUrl,
      installCode,
      chatButtonCode,
      demoUrl: `${appUrl}/widget-demo?key=${encodeURIComponent(widget.publicKey)}`,
      allowedDomains: widget.allowedDomains,
      emailForwardTo: typeof theme.emailForwardTo === "string" ? theme.emailForwardTo : "",
      emailForwardEnabled: theme.emailForwardEnabled === true,
      workingHoursEnabled: theme.workingHoursEnabled === true,
      workingHours:
        theme.workingHours && typeof theme.workingHours === "object"
          ? (theme.workingHours as Record<string, unknown>)
          : null,
      eyeCatcher: typeof theme.eyeCatcher === "string" ? theme.eyeCatcher : "",
      eyeCatcherEnabled: theme.eyeCatcherEnabled === true,
      eyeCatcherTheme: this.normalizeEyeCatcherTheme(theme.eyeCatcherTheme),
      slackWebhookUrl: typeof theme.slackWebhookUrl === "string" ? theme.slackWebhookUrl : "",
      preChatEnabled: theme.preChatEnabled === true,
      preChatFields: this.preChatFieldsFor(theme),
      postChatEnabled: theme.postChatEnabled === true,
      postChatMessage: typeof theme.postChatMessage === "string" ? theme.postChatMessage : "",
      bannedIps: this.bannedIpsFor(theme),
      inactivityEnabled: theme.inactivityEnabled === true,
      inactivityMessage: typeof theme.inactivityMessage === "string" ? theme.inactivityMessage : "",
      inactivitySeconds: typeof theme.inactivitySeconds === "number" ? theme.inactivitySeconds : 60,
      menuOptions: this.menuOptionsFor(theme),
      publicConfig: this.mapPublicConfig(widget)
    };
  }

  private mapPublicConfig(widget: ChatWidget): PublicWidgetConfigDto {
    const theme = this.toRecord(widget.theme);

    return {
      publicKey: widget.publicKey,
      name: widget.name,
      welcomeMessage: widget.welcomeMessage ?? "Hi there. How can we help?",
      offlineMessage: widget.offlineMessage ?? "Leave a message and the team will reply soon.",
      theme: {
        accentColor: typeof theme.accentColor === "string" ? theme.accentColor : "#0067FF",
        position: theme.position === "left" ? "left" : "right"
      },
      preChatEnabled: theme.preChatEnabled === true,
      preChatFields: this.preChatFieldsFor(theme),
      postChatEnabled: theme.postChatEnabled === true,
      postChatMessage:
        typeof theme.postChatMessage === "string" && theme.postChatMessage
          ? theme.postChatMessage
          : "Thanks for chatting! Anything else we can help with?",
      gtmContainerId: typeof theme.gtmContainerId === "string" ? theme.gtmContainerId : "",
      language: typeof theme.language === "string" ? theme.language : "en",
      hidePoweredBy: theme.hidePoweredBy === true,
      poweredByText: typeof theme.poweredByText === "string" ? theme.poweredByText : "",
      logoUrl: typeof theme.logoUrl === "string" ? theme.logoUrl : "",
      highContrast: theme.highContrast === true,
      largeText: theme.largeText === true,
      cookieConsent: theme.cookieConsent === true,
      workingHoursEnabled: theme.workingHoursEnabled === true,
      online: this.isWithinWorkingHours(theme.workingHoursEnabled === true, theme.workingHours),
      eyeCatcher: typeof theme.eyeCatcher === "string" ? theme.eyeCatcher : "",
      eyeCatcherEnabled: theme.eyeCatcherEnabled === true,
      eyeCatcherTheme: this.normalizeEyeCatcherTheme(theme.eyeCatcherTheme),
      inactivityEnabled: theme.inactivityEnabled === true,
      inactivityMessage:
        typeof theme.inactivityMessage === "string" && theme.inactivityMessage
          ? theme.inactivityMessage
          : "Are you still there? Let us know how we can help.",
      inactivitySeconds:
        typeof theme.inactivitySeconds === "number" ? theme.inactivitySeconds : 60,
      // Only the id + label reach the visitor; the reply is resolved server-side on tap.
      menuOptions: this.menuOptionsFor(theme).map((option) => ({
        id: option.id,
        label: option.label
      }))
    };
  }

  /** Default pre-chat fields (name + email) used when none are configured. */
  private static readonly DEFAULT_PRECHAT_FIELDS: FormFieldDto[] = [
    { id: "name", label: "Your name", type: "text", required: false },
    { id: "email", label: "Email", type: "email", required: false }
  ];

  private preChatFieldsFor(theme: Record<string, unknown>): FormFieldDto[] {
    const stored = this.normalizeFormFields(theme.preChatFields);
    return stored.length ? stored : WidgetsService.DEFAULT_PRECHAT_FIELDS;
  }

  /** Sanitize + de-duplicate a form-field array coming from the client or theme JSON. */
  private normalizeFormFields(raw: unknown): FormFieldDto[] {
    if (!Array.isArray(raw)) {
      return [];
    }

    const allowedTypes = new Set(["text", "email", "phone", "textarea"]);
    const seen = new Set<string>();
    const fields: FormFieldDto[] = [];

    for (const entry of raw) {
      if (!entry || typeof entry !== "object") {
        continue;
      }
      const record = entry as Record<string, unknown>;
      const label = typeof record.label === "string" ? record.label.trim().slice(0, 80) : "";
      if (!label) {
        continue;
      }
      const type = typeof record.type === "string" && allowedTypes.has(record.type)
        ? (record.type as FormFieldDto["type"])
        : "text";
      let id = typeof record.id === "string" && record.id.trim()
        ? record.id.trim().toLowerCase().replace(/[^a-z0-9_]/g, "_").slice(0, 40)
        : label.toLowerCase().replace(/[^a-z0-9_]/g, "_").slice(0, 40);
      if (!id) {
        id = `field_${fields.length + 1}`;
      }
      while (seen.has(id)) {
        id = `${id}_${fields.length + 1}`;
      }
      seen.add(id);
      fields.push({ id, label, type, required: record.required === true });
      if (fields.length >= 8) {
        break;
      }
    }

    return fields;
  }

  /** Auto-routing: pick the least-busy ONLINE agent, or null (queue) if none online. */
  private async pickAgentForRouting(organizationId: string): Promise<string | null> {
    const members = await this.prisma.userOrganization.findMany({
      where: { organizationId, agentStatus: "ONLINE" },
      select: { id: true, maxOpenChats: true }
    });
    if (!members.length) {
      return null;
    }

    // Skip agents who are off shift according to the work scheduler.
    const onShift = new Set(
      await this.schedules.filterOnShift(
        organizationId,
        members.map((member) => member.id)
      )
    );
    const available = members.filter((member) => onShift.has(member.id));
    if (!available.length) {
      return null;
    }

    const counts = await Promise.all(
      available.map(async (m) => ({
        id: m.id,
        maxOpenChats: m.maxOpenChats,
        open: await this.prisma.conversation.count({
          where: {
            organizationId,
            assignedAgentId: m.id,
            status: {
              in: [ConversationStatus.OPEN, ConversationStatus.PENDING, ConversationStatus.QUEUED]
            }
          }
        })
      }))
    );
    // Respect each agent's own "max open chats" limit before load-balancing.
    const withRoom = counts.filter((agent) => agent.open < agent.maxOpenChats);
    if (!withRoom.length) {
      return null;
    }

    withRoom.sort((a, b) => a.open - b.open);
    return withRoom[0]?.id ?? null;
  }

  /** True if now (in the schedule's timezone) is within the weekly working hours. */
  private isWithinWorkingHours(enabled: boolean, raw: unknown): boolean {
    if (!enabled) {
      return true;
    }
    const wh =
      raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
    const days = Array.isArray(wh.days) ? (wh.days as Array<Record<string, unknown>>) : [];
    if (days.length !== 7) {
      return true;
    }
    const tz = typeof wh.timezone === "string" && wh.timezone ? wh.timezone : "UTC";

    try {
      const parts = new Intl.DateTimeFormat("en-US", {
        timeZone: tz,
        weekday: "short",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false
      }).formatToParts(new Date());
      const wd = parts.find((p) => p.type === "weekday")?.value ?? "Sun";
      const hour = Number(parts.find((p) => p.type === "hour")?.value ?? "0");
      const minute = Number(parts.find((p) => p.type === "minute")?.value ?? "0");
      const order = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
      const day = days[order.indexOf(wd)];
      if (!day || day.on !== true) {
        return false;
      }
      const nowMin = (hour % 24) * 60 + minute;
      const parse = (value: unknown): number => {
        const str = typeof value === "string" ? value : "00:00";
        const [h, m] = str.split(":");
        return Number(h) * 60 + Number(m);
      };
      const from = parse(day.from);
      const to = parse(day.to);
      return nowMin >= from && nowMin <= to;
    } catch {
      return true;
    }
  }

  private mapConversation(
    conversation: Conversation,
    latestMessage?: Message | null
  ): ConversationDto {
    return {
      id: conversation.id,
      organizationId: conversation.organizationId,
      visitorId: conversation.visitorId,
      contactId: conversation.contactId,
      widgetId: conversation.widgetId,
      departmentId: conversation.departmentId,
      assignedAgentId: conversation.assignedAgentId,
      source: conversation.source,
      channel: conversation.channel,
      channelThreadId: conversation.channelThreadId,
      status: conversation.status,
      priority: conversation.priority,
      subject: conversation.subject,
      locale: conversation.locale,
      metadata: this.toRecord(conversation.metadata),
      firstResponseAt: conversation.firstResponseAt,
      lastMessageAt: conversation.lastMessageAt,
      resolvedAt: conversation.resolvedAt,
      closedAt: conversation.closedAt,
      createdAt: conversation.createdAt,
      updatedAt: conversation.updatedAt,
      latestMessage: latestMessage ? this.mapMessage(latestMessage) : null
    };
  }

  private mapMessage(message: Message): MessageDto {
    return {
      id: message.id,
      organizationId: message.organizationId,
      conversationId: message.conversationId,
      senderType: message.senderType,
      senderVisitorId: message.senderVisitorId,
      senderMembershipId: message.senderMembershipId,
      type: message.type,
      visibility: message.visibility,
      status: message.status,
      body: message.body,
      idempotencyKey: message.idempotencyKey,
      metadata: this.toRecord(message.metadata),
      createdAt: message.createdAt,
      editedAt: message.editedAt,
      deletedAt: message.deletedAt
    };
  }

  private normalizeExternalId(value: string | undefined): string {
    const trimmedValue = value?.trim();

    return trimmedValue ? `web:${trimmedValue.slice(0, 187)}` : `web:${this.generateSessionToken()}`;
  }

  /** Card numbers pasted into chat are masked before they are ever stored. */
  private safeBody(body: string): string {
    return maskCardNumbers(this.trimBody(body));
  }

  private trimBody(value: string): string {
    const body = value.trim();

    if (!body) {
      throw new BadRequestException("Message body cannot be empty");
    }

    return body;
  }

  private generateWidgetKey(): string {
    return `lcw_${randomBytes(18).toString("base64url")}`;
  }

  private generateWidgetSecret(): string {
    return randomBytes(32).toString("base64url");
  }

  private generateSessionToken(): string {
    return randomBytes(32).toString("base64url");
  }

  private hashToken(token: string): string {
    return createHash("sha256").update(token).digest("hex");
  }

  private toRecord(value: Prisma.JsonValue): Record<string, unknown> {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      return value;
    }

    return {};
  }

  private toJsonInput(value: Record<string, unknown> | undefined): Prisma.InputJsonValue {
    return (value ?? {}) as Prisma.InputJsonValue;
  }
}

function buildWidgetScript(): string {
  return String.raw`
(function () {
  if (window.LiveChatSaaSWidgetLoaded) return;
  window.LiveChatSaaSWidgetLoaded = true;

  function readKey(el) {
    if (!el) return null;
    return el.getAttribute("data-widget-key") || (el.src ? new URL(el.src).searchParams.get("key") : null);
  }

  var currentScript = document.currentScript;
  var widgetKey = readKey(currentScript);

  if (!widgetKey || !currentScript || !currentScript.src) {
    currentScript =
      document.querySelector("script[data-widget-key]") ||
      document.querySelector('script[src*="widget.js"]') ||
      currentScript;
    widgetKey = readKey(currentScript);
  }

  if (!widgetKey || !currentScript || !currentScript.src) {
    console.warn("[TalkZen] Missing data-widget-key.");
    return;
  }

  var scriptUrl = new URL(currentScript.src);
  var apiBase = scriptUrl.origin + scriptUrl.pathname.replace(/\/widget\.js$/, "");
  var socketOrigin = scriptUrl.origin;
  var storagePrefix = "lcw:" + widgetKey + ":";
  // Testing/demo helper: ?lcwreset=1 in the page URL wipes this widget's saved
  // session so the chat starts a brand-new conversation.
  try {
    if (window.location.search.indexOf("lcwreset=1") !== -1) {
      var _keys = [];
      for (var _i = 0; _i < localStorage.length; _i++) {
        var _k = localStorage.key(_i);
        if (_k && _k.indexOf(storagePrefix) === 0) _keys.push(_k);
      }
      for (var _j = 0; _j < _keys.length; _j++) localStorage.removeItem(_keys[_j]);
    }
  } catch (e) {}
  // Set once the public JS API is wired up; until then events go nowhere.
  var widgetEmit = function () {};
  var state = {
    config: null,
    conversationId: localStorage.getItem(storagePrefix + "conversationId") || "",
    preChatDone: localStorage.getItem(storagePrefix + "preChatDone") === "1",
    preChatAnswers: null,
    inactivityShown: false,
    renderedMessageIds: {},
    sessionToken: localStorage.getItem(storagePrefix + "sessionToken") || "",
    socket: null,
    visitorEmail: localStorage.getItem(storagePrefix + "visitorEmail") || "",
    visitorExternalId: localStorage.getItem(storagePrefix + "visitorExternalId") || "",
    visitorName: localStorage.getItem(storagePrefix + "visitorName") || ""
  };

  if (!state.visitorExternalId) {
    state.visitorExternalId = Math.random().toString(36).slice(2) + Date.now().toString(36);
    localStorage.setItem(storagePrefix + "visitorExternalId", state.visitorExternalId);
  }

  var root = document.createElement("div");
  root.setAttribute("data-livechat-widget", widgetKey);
  root.innerHTML =
    '<style>' +
    '.lcw-root{position:fixed;right:20px;bottom:20px;z-index:2147483000;font-family:Inter,ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}' +
    '.lcw-panel{display:none;width:min(380px,calc(100vw - 24px));height:min(620px,calc(100vh - 40px));overflow:hidden;border-radius:20px;background:#1b1b1e;color:#fff;box-shadow:0 24px 80px rgba(0,0,0,.45)}' +
    '.lcw-open .lcw-panel{display:flex;flex-direction:column}.lcw-open .lcw-launcher{display:none}' +
    '.lcw-panel .lcw-home,.lcw-panel .lcw-chat{display:none;flex-direction:column;height:100%;min-height:0}' +
    '.lcw-panel .lcw-home{display:flex}.lcw-panel.lcw-chat-active .lcw-home{display:none}.lcw-panel.lcw-chat-active .lcw-chat{display:flex}' +
    '.lcw-hero{background:linear-gradient(165deg,var(--lcw-accent,#0067FF),#1b1b1e 66%);padding:20px 22px 30px;position:relative}' +
    '.lcw-min{position:absolute;top:14px;right:16px;height:26px;width:26px;border:0;border-radius:8px;background:rgba(255,255,255,.16);color:#fff;cursor:pointer;font-size:15px;line-height:1}' +
    '.lcw-hero-title{font-size:25px;font-weight:800;line-height:1.15;margin-top:30px;max-width:15ch;text-transform:uppercase}' +
    '.lcw-home-body{flex:1;overflow:auto;padding:14px}' +
    '.lcw-brand-card{background:#2a2a2f;border-radius:16px;padding:16px;margin-top:-16px}' +
    '.lcw-brand-top{display:flex;align-items:center;gap:10px}' +
    '.lcw-av{height:34px;width:34px;border-radius:50%;background:#3a3a42;display:flex;align-items:center;justify-content:center;font-weight:800;font-size:12px;position:relative;flex:none}' +
    '.lcw-dot{position:absolute;right:-1px;top:-1px;height:10px;width:10px;border-radius:50%;background:#22c55e;border:2px solid #2a2a2f}' +
    '.lcw-brand-name{font-size:13px;font-weight:700}.lcw-brand-time{font-size:11px;color:#8a8a92}' +
    '.lcw-brand-msg{font-size:14px;color:#e6e6ea;margin:12px 0 14px;line-height:1.45}' +
    '.lcw-letschat{width:100%;border:0;border-radius:12px;background:var(--lcw-accent,#0067FF);color:var(--lcw-on-accent,#fff);font-weight:800;font-size:15px;padding:13px;cursor:pointer;display:flex;align-items:center;justify-content:center;gap:8px}' +
    '.lcw-tabs{display:flex;border-top:1px solid #2c2c31}.lcw-tab{flex:1;background:none;border:0;color:#8a8a92;padding:11px;cursor:pointer;font-size:11px;font-weight:600;display:flex;flex-direction:column;align-items:center;gap:3px}.lcw-tab.on{color:#fff}.lcw-tab b{font-size:17px;font-weight:400}' +
    '.lcw-chead{display:flex;align-items:center;gap:8px;padding:12px 14px}.lcw-icbtn{height:30px;width:30px;border:0;border-radius:8px;background:rgba(255,255,255,.08);color:#fff;cursor:pointer;font-size:14px}' +
    '.lcw-abar{display:flex;align-items:center;gap:10px;background:#26262b;margin:0 14px;padding:10px 12px;border-radius:12px}.lcw-agent-name{font-size:13px;font-weight:700}.lcw-agent-role{font-size:11px;color:#9a9aa2}' +
    '.lcw-messages{flex:1;min-height:0;overflow:auto;padding:14px;display:flex;flex-direction:column;gap:10px}' +
    '.lcw-agent-tag{align-self:flex-start;display:flex;align-items:center;gap:6px;margin:6px 0 -2px;font-size:11px;color:#9a9aa2}.lcw-agent-photo{width:18px;height:18px;border-radius:50%;object-fit:cover;flex:none}.lcw-agent-initial{display:flex;align-items:center;justify-content:center;background:#3a3a42;color:#fff;font-size:10px;font-weight:700}' +
    '.lcw-msg{max-width:82%;border-radius:14px;padding:10px 12px;font-size:13px;line-height:1.45;white-space:pre-wrap;word-break:break-word}.lcw-agent{align-self:flex-start;background:#2f2f36;color:#fff;border-bottom-left-radius:5px}.lcw-visitor{align-self:flex-end;background:var(--lcw-accent,#0067FF);color:var(--lcw-on-accent,#fff);border-bottom-right-radius:5px}.lcw-system{align-self:center;background:transparent;color:#8a8a92;font-size:12px}' +
    '.lcw-greet{align-self:stretch;background:#2f2f36;border-radius:14px;padding:12px}.lcw-greet-emoji{background:#f3f4f6;border-radius:10px;text-align:center;font-size:36px;padding:16px}.lcw-greet-txt{font-size:13px;color:#e6e6ea;margin-top:10px}.lcw-quick{display:flex;gap:8px;margin-top:10px}.lcw-q{border:0;border-radius:999px;padding:8px 15px;font-size:12px;font-weight:700;cursor:pointer}.lcw-q1{background:var(--lcw-accent,#0067FF);color:var(--lcw-on-accent,#fff)}.lcw-q2{background:#3a3a42;color:#dcdce2}' +
    '.lcw-form{display:flex;gap:8px;align-items:flex-end;padding:12px 14px}.lcw-input{flex:1;min-width:0;border:1px solid #3a3a42;border-radius:18px;padding:10px 14px;font-size:13px;outline:none;background:#26262b;color:#fff;font-family:inherit;line-height:1.4;resize:none;max-height:96px;overflow-y:auto}.lcw-input::placeholder{color:#8a8a92}.lcw-input:focus{border-color:var(--lcw-accent,#0067FF)}.lcw-send{height:38px;width:38px;flex:none;border:1px solid var(--lcw-accent,#0067FF);border-radius:50%;background:transparent;color:var(--lcw-accent,#0067FF);cursor:pointer;font-weight:900;font-size:16px}' +
    '.lcw-attach{height:38px;width:38px;flex:none;border:1px solid #3a3a42;border-radius:50%;background:transparent;color:#8a8a92;cursor:pointer;font-size:15px}.lcw-attach:hover{color:#fff;border-color:var(--lcw-accent,#0067FF)}.lcw-file{display:block;color:inherit;text-decoration:underline;word-break:break-all}.lcw-file-img{display:block;max-width:180px;border-radius:10px;margin-top:6px}' +
    '.lcw-launcher{height:60px;width:60px;border:0;border-radius:50%;background:var(--lcw-accent,#0067FF);color:#fff;box-shadow:0 16px 40px rgba(0,0,0,.3);cursor:pointer;font-size:26px}.lcw-powered{font-size:10px;color:#6b6b72;text-align:center;padding:8px}' +
    '</style>' +
    '<div class="lcw-root">' +
      '<section class="lcw-panel" aria-label="Live chat">' +
        '<div class="lcw-home">' +
          '<div class="lcw-hero"><button class="lcw-min" type="button" aria-label="Minimize">&#8722;</button><div class="lcw-hero-title">Welcome \u{1F44B}</div></div>' +
          '<div class="lcw-home-body"><div class="lcw-brand-card">' +
            '<div class="lcw-brand-top"><div class="lcw-av"><span class="lcw-brand-ini">LC</span><span class="lcw-dot"></span></div><div><div class="lcw-brand-name">Support</div><div class="lcw-brand-time">Online</div></div></div>' +
            '<div class="lcw-brand-msg">Hi, let us know if you have any questions.</div>' +
            '<button class="lcw-letschat" type="button">Let’s chat ➤</button>' +
          '</div></div>' +
          '<div class="lcw-tabs"><button class="lcw-tab lcw-tab-home on" type="button"><b>\u{1F3E0}</b>Home</button><button class="lcw-tab lcw-tab-chat" type="button"><b>\u{1F4AC}</b>Chat</button></div>' +
          '<div class="lcw-powered">Powered by TalkZen</div>' +
        '</div>' +
        '<div class="lcw-chat">' +
          '<header class="lcw-chead"><button class="lcw-back lcw-icbtn" type="button" aria-label="Back">&#8592;</button><div style="flex:1"></div><button class="lcw-close lcw-icbtn" type="button" aria-label="Close">&#10005;</button></header>' +
          '<div class="lcw-abar"><div class="lcw-av"><span class="lcw-agent-ini">LC</span><span class="lcw-dot" style="border-color:#26262b"></span></div><div><div class="lcw-agent-name">Support</div><div class="lcw-agent-role">We reply in a few minutes</div></div></div>' +
          '<div class="lcw-messages"></div>' +
          '<form class="lcw-form"><input class="lcw-file-input" type="file" hidden /><button class="lcw-attach" type="button" aria-label="Attach a file">📎</button><textarea class="lcw-input" autocomplete="off" rows="1" placeholder="Write a message..."></textarea><button class="lcw-send" type="submit">➤</button></form>' +
          '<div class="lcw-powered">Powered by TalkZen</div>' +
        '</div>' +
      '</section>' +
      '<button class="lcw-launcher" type="button" aria-label="Open chat">\u{1F4AC}</button>' +
    '</div>';
  document.body.appendChild(root);

  var container = root.querySelector(".lcw-root");
  var panel = root.querySelector(".lcw-panel");
  var launcher = root.querySelector(".lcw-launcher");
  var closeButton = root.querySelector(".lcw-close");
  var messages = root.querySelector(".lcw-messages");
  var form = root.querySelector(".lcw-form");
  var input = root.querySelector(".lcw-input");
  var tabHome = root.querySelector(".lcw-tab-home");
  var tabChat = root.querySelector(".lcw-tab-chat");
  var letsChat = root.querySelector(".lcw-letschat");
  var backBtn = root.querySelector(".lcw-back");
  var minBtn = root.querySelector(".lcw-min");

  function showHome() {
    panel.classList.remove("lcw-chat-active");
    tabHome.classList.add("on");
    tabChat.classList.remove("on");
  }
  function showChat() {
    panel.classList.add("lcw-chat-active");
    tabHome.classList.remove("on");
    tabChat.classList.add("on");
    ensureReady().then(function () { maybeShowPreChat(); maybeShowGreeting(); resetInactivityTimer(); }).catch(function () {});
    setTimeout(function () { input.focus(); }, 40);
  }
  function openPanel() {
    container.classList.add("lcw-open");
    if (state.conversationId) { showChat(); reportRead(); } else { showHome(); }
  }

  // Inactivity nudge: auto-post a message if the visitor goes quiet mid-chat.
  var inactivityTimer = null;
  function resetInactivityTimer() {
    if (!state.config || !state.config.inactivityEnabled) return;
    if (inactivityTimer) clearTimeout(inactivityTimer);
    if (state.inactivityShown) return;
    var seconds = Number(state.config.inactivitySeconds) || 60;
    inactivityTimer = setTimeout(function () {
      if (state.inactivityShown) return;
      if (!container.classList.contains("lcw-open")) return;
      state.inactivityShown = true;
      addSystem(state.config.inactivityMessage || "Are you still there?");
    }, seconds * 1000);
  }

  launcher.addEventListener("click", openPanel);
  letsChat.addEventListener("click", showChat);
  tabChat.addEventListener("click", showChat);
  tabHome.addEventListener("click", showHome);
  backBtn.addEventListener("click", showHome);
  minBtn.addEventListener("click", function () { container.classList.remove("lcw-open"); });

  // The 👋 greeting card with quick-reply buttons (first thing in a fresh chat).
  function maybeShowGreeting() {
    if (state.conversationId || root.querySelector(".lcw-greet") || messages.children.length > 0) return;
    var welcome = state.away
      ? ((state.config && state.config.offlineMessage) || "We are away. Leave a message and we will reply soon.")
      : ((state.config && state.config.welcomeMessage) || t("welcome"));
    var card = document.createElement("div");
    card.className = "lcw-greet";
    card.innerHTML =
      '<div class="lcw-greet-emoji">\u{1F44B}</div>' +
      '<div class="lcw-greet-txt"></div>' +
      '<div class="lcw-quick"><button class="lcw-q lcw-q1" type="button"></button><button class="lcw-q lcw-q2" type="button"></button></div>';
    card.querySelector(".lcw-greet-txt").textContent = welcome;
    card.querySelector(".lcw-q1").textContent = t("chatNow");
    card.querySelector(".lcw-q2").textContent = t("browsing");
    messages.appendChild(card);
    card.querySelector(".lcw-q1").addEventListener("click", function () { card.remove(); showMenuOptions(); input.focus(); });
    card.querySelector(".lcw-q2").addEventListener("click", function () { card.remove(); });
    // If quick-reply menu options are configured, show them right away too.
    if (state.config && state.config.menuOptions && state.config.menuOptions.length) {
      showMenuOptions();
    }
  }

  // Chatbot flow: render configured quick-reply buttons; a tap sends the label + bot reply.
  function showMenuOptions() {
    var opts = state.config && state.config.menuOptions;
    if (!opts || !opts.length) return;
    if (root.querySelector(".lcw-menu")) return;
    var wrap = document.createElement("div");
    wrap.className = "lcw-menu";
    wrap.style.cssText = "display:flex;flex-direction:column;gap:6px;align-self:flex-start;max-width:82%;margin-top:2px";
    opts.forEach(function (opt) {
      var b = document.createElement("button");
      b.type = "button";
      b.textContent = opt.label;
      b.style.cssText = "text-align:left;border:1px solid var(--lcw-accent,#0067FF);background:transparent;color:inherit;border-radius:10px;padding:9px 12px;font-size:13px;cursor:pointer";
      b.addEventListener("click", function () { wrap.remove(); selectMenuOption(opt); });
      wrap.appendChild(b);
    });
    messages.appendChild(wrap);
    messages.scrollTop = messages.scrollHeight;
  }

  function selectMenuOption(opt) {
    var reqReply = function (convId) {
      fetchJson("/widgets/public/" + encodeURIComponent(widgetKey) + "/conversations/" + encodeURIComponent(convId) + "/menu-reply", {
        method: "POST",
        body: { sessionToken: state.sessionToken, optionId: opt.id }
      }).then(function (msg) { if (msg) renderMessage(msg); }).catch(function () {});
    };
    ensureReady().then(function () {
      if (!state.conversationId) {
        var chatMeta = { pageUrl: window.location.href };
        if (state.preChatAnswers) chatMeta.preChat = state.preChatAnswers;
        var createBody = { sessionToken: state.sessionToken, body: opt.label, subject: "Website chat", metadata: chatMeta };
        if (state.visitorName) createBody.name = state.visitorName;
        if (state.visitorEmail) createBody.email = state.visitorEmail;
        return fetchJson("/widgets/public/" + encodeURIComponent(widgetKey) + "/conversations", {
          method: "POST",
          body: createBody
        }).then(function (result) {
          state.conversationId = result.conversation.id;
          localStorage.setItem(storagePrefix + "conversationId", state.conversationId);
          widgetEmit("chatStarted", { conversationId: state.conversationId });
          renderMessage(result.message);
          if (state.socket) state.socket.emit("conversation.join", { conversationId: state.conversationId });
          reqReply(state.conversationId);
        });
      }
      return fetchJson("/widgets/public/" + encodeURIComponent(widgetKey) + "/conversations/" + encodeURIComponent(state.conversationId) + "/messages", {
        method: "POST",
        body: { sessionToken: state.sessionToken, body: opt.label, idempotencyKey: "menu-" + Date.now() + "-" + Math.random().toString(36).slice(2) }
      }).then(function (msg) { renderMessage(msg); reqReply(state.conversationId); });
    }).catch(function () { addSystem("Could not load that option. Please try again."); });
  }

  function maybeShowPreChat() {
    if (
      state.config &&
      state.config.preChatEnabled &&
      !state.preChatDone &&
      !state.conversationId
    ) {
      showPreChatForm();
    }
  }

  function preChatFields() {
    var fields = state.config && state.config.preChatFields;
    if (!fields || !fields.length) {
      return [
        { id: "name", label: "Your name", type: "text", required: false },
        { id: "email", label: "Email", type: "email", required: false }
      ];
    }
    return fields;
  }

  function showPreChatForm() {
    if (root.querySelector(".lcw-prechat")) return;
    var wrap = document.createElement("form");
    wrap.className = "lcw-prechat lcw-msg lcw-agent";
    wrap.style.maxWidth = "100%";
    var fieldStyle = "width:100%;box-sizing:border-box;margin-bottom:8px;padding:10px;border:1px solid #3a3a42;border-radius:9px;font-size:13px;background:#26262b;color:#fff;outline:none";
    var html = '<div style="font-weight:700;margin-bottom:10px">Before we start, who are we chatting with?</div>';
    var fields = preChatFields();
    fields.forEach(function (field, index) {
      var req = field.required ? " required" : "";
      var star = field.required ? " *" : "";
      if (field.type === "textarea") {
        html += '<textarea data-field="' + index + '" placeholder="' + escapeAttr(field.label) + star + '" rows="2" style="' + fieldStyle + '"' + req + '></textarea>';
      } else {
        var inputType = field.type === "email" ? "email" : field.type === "phone" ? "tel" : "text";
        html += '<input data-field="' + index + '" type="' + inputType + '" placeholder="' + escapeAttr(field.label) + star + '" style="' + fieldStyle + '"' + req + ' />';
      }
    });
    html += '<button type="submit" style="width:100%;padding:11px;border:0;border-radius:9px;background:var(--lcw-accent,#0067FF);color:var(--lcw-on-accent,#fff);font-weight:800;cursor:pointer">' + t("startChat") + '</button>';
    wrap.innerHTML = html;
    messages.appendChild(wrap);
    messages.scrollTop = messages.scrollHeight;
    form.style.display = "none";
    wrap.addEventListener("submit", function (event) {
      event.preventDefault();
      var answers = {};
      var anyValue = false;
      var els = wrap.querySelectorAll("[data-field]");
      for (var i = 0; i < els.length; i++) {
        var field = fields[i];
        var value = els[i].value.trim();
        if (field.required && !value) { els[i].focus(); return; }
        if (value) {
          answers[field.id] = value;
          anyValue = true;
          if (field.id === "name" || field.type === "text" && !state.visitorName) state.visitorName = state.visitorName || value;
          if (field.id === "email" || field.type === "email") state.visitorEmail = value;
        }
      }
      if (answers.name) state.visitorName = answers.name;
      if (!anyValue) return;
      state.preChatAnswers = answers;
      if (state.visitorName) localStorage.setItem(storagePrefix + "visitorName", state.visitorName);
      if (state.visitorEmail) localStorage.setItem(storagePrefix + "visitorEmail", state.visitorEmail);
      localStorage.setItem(storagePrefix + "preChatDone", "1");
      state.preChatDone = true;
      wrap.remove();
      form.style.display = "";
      input.focus();
    });
  }

  function escapeAttr(value) {
    return String(value).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  }

  // Post-chat form: shown once the visitor rates the chat, if enabled.
  function maybeShowPostChat() {
    if (!state.config || !state.config.postChatEnabled) return;
    if (!state.conversationId) return;
    if (localStorage.getItem(storagePrefix + "postChat:" + state.conversationId)) return;
    if (root.querySelector(".lcw-postchat")) return;
    var wrap = document.createElement("form");
    wrap.className = "lcw-postchat lcw-msg lcw-agent";
    wrap.style.maxWidth = "100%";
    var fieldStyle = "width:100%;box-sizing:border-box;margin-bottom:8px;padding:10px;border:1px solid #3a3a42;border-radius:9px;font-size:13px;background:#26262b;color:#fff;outline:none";
    var msg = state.config.postChatMessage || "Thanks for chatting! Anything else we can help with?";
    wrap.innerHTML =
      '<div style="font-weight:700;margin-bottom:10px">' + escapeAttr(msg) + '</div>' +
      '<textarea class="lcw-post-note" placeholder="Leave us a note (optional)" rows="2" style="' + fieldStyle + '"></textarea>' +
      '<button type="submit" style="width:100%;padding:11px;border:0;border-radius:9px;background:var(--lcw-accent,#0067FF);color:var(--lcw-on-accent,#fff);font-weight:800;cursor:pointer">Send</button>';
    messages.appendChild(wrap);
    messages.scrollTop = messages.scrollHeight;
    wrap.addEventListener("submit", function (event) {
      event.preventDefault();
      var note = wrap.querySelector(".lcw-post-note").value.trim();
      localStorage.setItem(storagePrefix + "postChat:" + state.conversationId, "1");
      if (note) { sendMessage(note); }
      wrap.remove();
      addSystem("Thanks for your feedback!");
    });
  }
  closeButton.addEventListener("click", function () {
    container.classList.remove("lcw-open");
  });
  var stopTypingTimer = null;
  function emitTyping(isTyping, preview) {
    if (!state.socket || !state.conversationId) return;
    state.socket.emit("typing.update", {
      conversationId: state.conversationId,
      isTyping: isTyping,
      preview: isTyping ? String(preview || "").slice(0, 200) : ""
    });
  }
  // Message sneak-peek: show what the visitor is typing in the agent's live-visitors
  // list, EVEN before the first message is sent (no conversation yet).
  function emitVisitorPreview(isTyping, preview) {
    if (!state.socket) return;
    state.socket.emit("visitor.preview", {
      isTyping: isTyping,
      preview: isTyping ? String(preview || "").slice(0, 200) : ""
    });
  }
  function autoGrowInput() {
    input.style.height = "auto";
    input.style.height = Math.min(input.scrollHeight, 96) + "px";
  }

  input.addEventListener("input", function () {
    autoGrowInput();
    emitTyping(input.value.length > 0, input.value);
    emitVisitorPreview(input.value.length > 0, input.value);
    if (stopTypingTimer) clearTimeout(stopTypingTimer);
    stopTypingTimer = setTimeout(function () {
      emitTyping(false, "");
      emitVisitorPreview(false, "");
    }, 2500);
    state.inactivityShown = false;
    resetInactivityTimer();
  });

  function submitComposer() {
    var body = input.value.trim();
    if (!body) return;
    input.value = "";
    autoGrowInput();
    if (stopTypingTimer) clearTimeout(stopTypingTimer);
    emitTyping(false, "");
    emitVisitorPreview(false, "");
    sendMessage(body);
  }

  // Enter sends the message; Shift+Enter inserts a new line.
  input.addEventListener("keydown", function (event) {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      submitComposer();
    }
  });

  form.addEventListener("submit", function (event) {
    event.preventDefault();
    submitComposer();
  });

  /** Black or white, whichever can actually be read on the given background. */
  function readableOn(hex) {
    var clean = String(hex || "").replace("#", "");
    if (clean.length === 3) {
      clean = clean[0] + clean[0] + clean[1] + clean[1] + clean[2] + clean[2];
    }
    if (!/^[0-9a-fA-F]{6}$/.test(clean)) {
      return "#ffffff";
    }
    var channel = function (start) {
      var value = parseInt(clean.slice(start, start + 2), 16) / 255;
      return value <= 0.03928 ? value / 12.92 : Math.pow((value + 0.055) / 1.055, 2.4);
    };
    var luminance = 0.2126 * channel(0) + 0.7152 * channel(2) + 0.0722 * channel(4);

    return luminance > 0.45 ? "#111111" : "#ffffff";
  }

  fetchJson("/widgets/public/" + encodeURIComponent(widgetKey) + "/config")
    .then(function (config) {
      state.config = config;
      var accent = config.theme && config.theme.accentColor ? config.theme.accentColor : "#0067FF";
      container.style.setProperty("--lcw-accent", accent);
      // Text sitting on the accent must stay readable whatever colour the workspace picked —
      // black on a dark blue is as unreadable as white on a yellow.
      container.style.setProperty("--lcw-on-accent", readableOn(accent));
      if (config.theme && config.theme.position === "left") {
        container.style.left = "20px";
        container.style.right = "auto";
      }
      var brand = config.name || "Support";
      var ini = brand.replace(/[^A-Za-z0-9 ]/g, "").split(" ").map(function (w) { return w.charAt(0); }).join("").slice(0, 2).toUpperCase() || "LC";
      root.querySelector(".lcw-brand-name").textContent = brand;
      root.querySelector(".lcw-agent-name").textContent = brand;
      root.querySelector(".lcw-brand-ini").textContent = ini;
      root.querySelector(".lcw-agent-ini").textContent = ini;
      // White-label: hide or relabel the "Powered by" footer, and optionally show a logo.
      var powered = root.querySelectorAll(".lcw-powered");
      for (var pi = 0; pi < powered.length; pi++) {
        if (config.hidePoweredBy) {
          powered[pi].style.display = "none";
        } else if (config.poweredByText) {
          powered[pi].textContent = config.poweredByText;
        }
      }
      if (config.logoUrl) {
        var avatars = root.querySelectorAll(".lcw-av");
        for (var ai = 0; ai < avatars.length; ai++) {
          avatars[ai].style.background = "#fff center/cover no-repeat url('" + config.logoUrl.replace(/'/g, "") + "')";
          var initEl = avatars[ai].querySelector("span:not(.lcw-dot)");
          if (initEl) initEl.style.display = "none";
        }
      }
      // Working hours: if enabled and currently offline, show "away" mode.
      var away = config.workingHoursEnabled === true && config.online === false;
      state.away = away;
      // Chat buttons on the page show the same online/offline state as the bubble.
      if (window.LiveChatSaaS && window.LiveChatSaaS.refreshButtons) {
        window.LiveChatSaaS.refreshButtons();
      }
      var welcome = away
        ? (config.offlineMessage || "We are away right now. Leave a message and we will reply soon.")
        : (config.welcomeMessage || t("welcome"));
      root.querySelector(".lcw-brand-msg").textContent = welcome;
      if (away) {
        var dots = root.querySelectorAll(".lcw-dot");
        for (var di = 0; di < dots.length; di++) { dots[di].style.background = "#94a3b8"; }
        var bt = root.querySelector(".lcw-brand-time"); if (bt) bt.textContent = "Away";
        var ar = root.querySelector(".lcw-agent-role"); if (ar) ar.textContent = "Away — leave a message";
      }
      applyLanguage(config.language || "en");
      applyAccessibility(config);
      if (config.cookieConsent) {
        showCookieConsent();
      }
      if (config.gtmContainerId) {
        setupGtm(config.gtmContainerId);
      }
      if (config.eyeCatcherEnabled && config.eyeCatcher) {
        setTimeout(showEyeCatcher, 2500);
      }
    })
    .catch(function () {
      addSystem("Chat is temporarily unavailable.");
    });

  // Eye-catcher: a small teaser bubble above the launcher before the widget opens.
  function showEyeCatcher() {
    if (container.classList.contains("lcw-open")) return;
    if (root.querySelector(".lcw-eye") || localStorage.getItem(storagePrefix + "eyeSeen")) return;
    var tip = document.createElement("div");
    tip.className = "lcw-eye";
    // The look is picked in Settings; each one is a different teaser style, same behaviour.
    var looks = {
      bubble: "background:#fff;color:#111;border-radius:14px;padding:12px 30px 12px 14px;box-shadow:0 12px 34px rgba(0,0,0,.25)",
      card: "background:#fff;color:#111;border-radius:12px;padding:14px 30px 14px 14px;border-left:4px solid var(--lcw-accent,#0067FF);box-shadow:0 12px 34px rgba(0,0,0,.2)",
      banner: "background:var(--lcw-accent,#0067FF);color:#fff;border-radius:10px;padding:12px 30px 12px 14px;box-shadow:0 10px 26px rgba(0,0,0,.25);font-weight:700",
      pill: "background:#fff;color:#111;border-radius:999px;padding:10px 32px 10px 18px;box-shadow:0 10px 26px rgba(0,0,0,.2)",
      dark: "background:#1f1f23;color:#fff;border-radius:14px;padding:12px 30px 12px 14px;box-shadow:0 12px 34px rgba(0,0,0,.35)",
      avatar: "background:#fff;color:#111;border-radius:14px;padding:12px 30px 12px 46px;box-shadow:0 12px 34px rgba(0,0,0,.25)"
    };
    var look = looks[state.config.eyeCatcherTheme] || looks.bubble;
    tip.style.cssText = "position:absolute;bottom:74px;right:0;max-width:240px;font-size:13px;line-height:1.4;cursor:pointer;" + look;
    tip.textContent = state.config.eyeCatcher;
    if (state.config.eyeCatcherTheme === "avatar") {
      var face = document.createElement("span");
      face.textContent = "💬";
      face.style.cssText = "position:absolute;left:10px;top:10px;width:26px;height:26px;border-radius:50%;background:var(--lcw-accent,#0067FF);display:grid;place-items:center;font-size:14px";
      tip.appendChild(face);
    }
    var x = document.createElement("button");
    x.type = "button";
    x.textContent = "×";
    x.style.cssText = "position:absolute;top:4px;right:6px;border:0;background:none;font-size:16px;cursor:pointer;color:#888";
    x.onclick = function (e) { e.stopPropagation(); localStorage.setItem(storagePrefix + "eyeSeen", "1"); tip.remove(); };
    tip.appendChild(x);
    tip.addEventListener("click", function () { tip.remove(); openPanel(); showChat(); });
    container.appendChild(tip);
  }

  // Public JS API: what a website can do with the chat from its own code.
  // Anything here is callable before the widget has finished loading, so every method
  // either works on the DOM we already built or waits for the session.
  window.LiveChatSaaS = window.LiveChatSaaS || {};
  var listeners = {};

  /** Tell the page something happened: on("chatStarted" | "message" | "opened" | "closed"). */
  function emit(event, payload) {
    var handlers = listeners[event];
    if (!handlers) return;
    for (var i = 0; i < handlers.length; i++) {
      try { handlers[i](payload); } catch (e) {}
    }
  }
  widgetEmit = emit;

  /**
   * Chat buttons: any element on the page marked data-livechat-button opens the chat.
   * We also stamp data-livechat-status on it so the site can grey it out when nobody is in,
   * and re-scan on DOM changes so buttons rendered later still work.
   */
  function wireChatButtons() {
    var buttons = document.querySelectorAll("[data-livechat-button]");
    for (var i = 0; i < buttons.length; i++) {
      var button = buttons[i];
      if (!button.__lcwWired) {
        button.__lcwWired = true;
        button.addEventListener("click", function (event) {
          event.preventDefault();
          window.LiveChatSaaS.open();
        });
      }
      button.setAttribute("data-livechat-status", state.away ? "offline" : "online");
    }
  }
  window.LiveChatSaaS.refreshButtons = wireChatButtons;
  wireChatButtons();
  // Re-scan when the page changes, but coalesce bursts — a busy app can fire
  // thousands of mutations and we only need one sweep after they settle.
  if (window.MutationObserver) {
    var rescan = null;
    new MutationObserver(function () {
      if (rescan) return;
      rescan = setTimeout(function () { rescan = null; wireChatButtons(); }, 250);
    }).observe(document.documentElement, { childList: true, subtree: true });
  }

  window.LiveChatSaaS.on = function (event, handler) {
    if (typeof handler !== "function") return function () {};
    listeners[event] = listeners[event] || [];
    listeners[event].push(handler);
    return function off() {
      var handlers = listeners[event] || [];
      var at = handlers.indexOf(handler);
      if (at >= 0) handlers.splice(at, 1);
    };
  };

  window.LiveChatSaaS.open = function () { openPanel(); showChat(); emit("opened", {}); };
  window.LiveChatSaaS.close = function () { container.classList.remove("lcw-open"); emit("closed", {}); };
  window.LiveChatSaaS.toggle = function () {
    if (container.classList.contains("lcw-open")) { window.LiveChatSaaS.close(); }
    else { window.LiveChatSaaS.open(); }
  };
  window.LiveChatSaaS.isOpen = function () { return container.classList.contains("lcw-open"); };

  /** Take the bubble off the page entirely — for pages that have their own chat button. */
  window.LiveChatSaaS.hide = function () { container.style.display = "none"; };
  window.LiveChatSaaS.show = function () { container.style.display = ""; };

  /**
   * Tell us who the visitor is, when the site already knows (they are signed in).
   * Saves them retyping it into the pre-chat form.
   */
  window.LiveChatSaaS.setCustomer = function (details) {
    if (!details || typeof details !== "object") return;
    if (details.name) {
      state.visitorName = String(details.name).slice(0, 160);
      try { localStorage.setItem(storagePrefix + "visitorName", state.visitorName); } catch (e) {}
    }
    if (details.email) {
      state.visitorEmail = String(details.email).slice(0, 190);
      try { localStorage.setItem(storagePrefix + "visitorEmail", state.visitorEmail); } catch (e) {}
    }
    if (details.id) {
      state.visitorExternalId = String(details.id).slice(0, 180);
      try { localStorage.setItem(storagePrefix + "visitorExternalId", state.visitorExternalId); } catch (e) {}
    }
    // Already known: don't ask again.
    if (state.visitorName && state.visitorEmail) {
      state.preChatDone = true;
      try { localStorage.setItem(storagePrefix + "preChatDone", "1"); } catch (e) {}
    }
  };

  /** Send a message as the visitor, e.g. from a "Ask about this product" button. */
  window.LiveChatSaaS.sendMessage = function (text) {
    var body = String(text == null ? "" : text).trim();
    if (!body) return Promise.resolve(null);
    openPanel();
    showChat();
    sendMessage(body);
  };
  window.LiveChatSaaS.trackSale = function (amount, currency, reference) {
    var value = Number(amount) || 0;
    var cur = currency || "USD";
    trackGtm("livechat_sale", { value: value, currency: cur });
    try { localStorage.setItem(storagePrefix + "lastSale", String(amount)); } catch (e) {}
    // Persist the sale so it shows up in Ecommerce reports (needs an active session).
    ensureReady().then(function () {
      if (!state.sessionToken) return;
      var body = {
        sessionToken: state.sessionToken,
        amountCents: Math.round(value * 100),
        currency: String(cur).toLowerCase()
      };
      if (reference) body.reference = String(reference);
      if (state.conversationId) body.conversationId = state.conversationId;
      fetchJson("/widgets/public/" + encodeURIComponent(widgetKey) + "/sales", {
        method: "POST",
        body: body
      }).catch(function () {});
    }).catch(function () {});
  };

  // --- Languages: translate the widget's own UI chrome ---
  var LCW_I18N = {
    en: { subtitle: "We usually reply instantly", placeholder: "Write a message...", welcome: "Hi, let us know if you have any questions.", startChat: "Start chat", cookie: "We use cookies to power this chat.", accept: "OK", chatNow: "Chat now", browsing: "Just browsing" },
    ur: { subtitle: "ہم عام طور پر فوری جواب دیتے ہیں", placeholder: "پیغام لکھیں...", welcome: "سلام! کوئی سوال ہو تو بتائیں۔", startChat: "چیٹ شروع کریں", cookie: "یہ چیٹ کوکیز استعمال کرتی ہے۔", accept: "ٹھیک ہے", chatNow: "ابھی چیٹ کریں", browsing: "بس دیکھ رہا ہوں" },
    es: { subtitle: "Solemos responder al instante", placeholder: "Escribe un mensaje...", welcome: "Hola, dinos si tienes alguna pregunta.", startChat: "Iniciar chat", cookie: "Usamos cookies para este chat.", accept: "OK", chatNow: "Chatear ahora", browsing: "Solo mirando" },
    fr: { subtitle: "Nous répondons généralement vite", placeholder: "Écrivez un message...", welcome: "Bonjour, dites-nous si vous avez des questions.", startChat: "Démarrer le chat", cookie: "Nous utilisons des cookies pour ce chat.", accept: "OK", chatNow: "Discuter", browsing: "Je regarde" },
    de: { subtitle: "Wir antworten meist sofort", placeholder: "Nachricht schreiben...", welcome: "Hallo, sag uns Bescheid, wenn du Fragen hast.", startChat: "Chat starten", cookie: "Wir verwenden Cookies für diesen Chat.", accept: "OK", chatNow: "Jetzt chatten", browsing: "Nur schauen" },
    ar: { subtitle: "عادة ما نرد فورًا", placeholder: "اكتب رسالة...", welcome: "مرحبًا، أخبرنا إن كان لديك أي أسئلة.", startChat: "ابدأ المحادثة", cookie: "نستخدم ملفات تعريف الارتباط.", accept: "حسنًا", chatNow: "تحدث الآن", browsing: "أتصفح فقط" },
    hi: { subtitle: "हम आमतौर पर तुरंत जवाब देते हैं", placeholder: "संदेश लिखें...", welcome: "नमस्ते, कोई सवाल हो तो बताएं।", startChat: "चैट शुरू करें", cookie: "हम इस चैट के लिए कुकीज़ का उपयोग करते हैं।", accept: "ठीक है", chatNow: "अभी चैट करें", browsing: "बस देख रहा हूँ" },
    pt: { subtitle: "Costumamos responder na hora", placeholder: "Escreva uma mensagem...", welcome: "Olá, avise-nos se tiver alguma dúvida.", startChat: "Iniciar chat", cookie: "Usamos cookies para este chat.", accept: "OK", chatNow: "Conversar", browsing: "Só olhando" }
  };
  function t(key) {
    var lang = (state.config && state.config.language) || "en";
    var table = LCW_I18N[lang] || LCW_I18N.en;
    return table[key] || LCW_I18N.en[key] || key;
  }
  function applyLanguage(lang) {
    var rtl = lang === "ar" || lang === "ur";
    root.setAttribute("dir", rtl ? "rtl" : "ltr");
    var sub = root.querySelector(".lcw-subtitle");
    if (sub) sub.textContent = t("subtitle");
    if (input) input.setAttribute("placeholder", t("placeholder"));
  }
  function applyAccessibility(config) {
    if (config.highContrast) {
      container.style.setProperty("--lcw-accent", "#000000");
      root.style.filter = "contrast(1.15)";
    }
    if (config.largeText) {
      root.style.fontSize = "16px";
    }
  }
  function showCookieConsent() {
    if (localStorage.getItem(storagePrefix + "cookieOk")) return;
    var bar = document.createElement("div");
    bar.style.cssText = "position:absolute;left:0;right:0;bottom:0;background:#111214;color:#fff;font-size:12px;padding:10px 12px;display:flex;gap:8px;align-items:center;z-index:5";
    bar.innerHTML = '<span style="flex:1">' + t("cookie") + '</span>';
    var btn = document.createElement("button");
    btn.textContent = t("accept");
    btn.style.cssText = "border:0;border-radius:6px;background:var(--lcw-accent,#0067FF);color:#fff;padding:6px 12px;font-weight:800;cursor:pointer";
    btn.onclick = function () { localStorage.setItem(storagePrefix + "cookieOk", "1"); bar.remove(); };
    bar.appendChild(btn);
    root.appendChild(bar);
  }

  // Google Tag Manager: load the real container and push chat events to dataLayer.
  function setupGtm(containerId) {
    if (window.__lcwGtmLoaded) return;
    window.__lcwGtmLoaded = true;
    window.dataLayer = window.dataLayer || [];
    window.dataLayer.push({ "gtm.start": new Date().getTime(), event: "gtm.js" });
    var s = document.createElement("script");
    s.async = true;
    s.src = "https://www.googletagmanager.com/gtm.js?id=" + encodeURIComponent(containerId);
    document.head.appendChild(s);
    trackGtm("livechat_loaded");
  }

  function trackGtm(event, extra) {
    if (!state.config || !state.config.gtmContainerId || !window.dataLayer) return;
    var payload = { event: event };
    if (extra) {
      for (var k in extra) {
        if (Object.prototype.hasOwnProperty.call(extra, k)) payload[k] = extra[k];
      }
    }
    window.dataLayer.push(payload);
  }

  function ensureSession() {
    if (state.sessionToken) return Promise.resolve();

    return fetchJson("/widgets/public/" + encodeURIComponent(widgetKey) + "/sessions", {
      method: "POST",
      body: {
        visitorExternalId: state.visitorExternalId,
        pageUrl: window.location.href,
        pageTitle: document.title,
        referrer: document.referrer || "",
        metadata: {
          timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || ""
        }
      }
    }).then(function (session) {
      state.sessionToken = session.sessionToken;
      localStorage.setItem(storagePrefix + "sessionToken", state.sessionToken);
    });
  }

  function ensureReady() {
    return ensureSession().then(function () {
      connectSocket();
      loadHistory();
    });
  }

  function sendHeartbeat() {
    if (!state.sessionToken) return;
    fetch(apiBase + "/widgets/public/" + encodeURIComponent(widgetKey) + "/heartbeat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sessionToken: state.sessionToken,
        pageUrl: window.location.href,
        pageTitle: document.title
      }),
      mode: "cors",
      keepalive: true
    })
      .then(function (response) { return response.json(); })
      .then(function (result) { adoptInvitedConversation(result && result.activeConversationId); })
      .catch(function () {});
  }

  /**
   * Pick up a chat an agent opened proactively (Traffic → Start chat), if the real-time push
   * below missed us — the page had been reloaded, or the socket had dropped. A no-op for a
   * conversation we already know about, so a heartbeat firing every 25 seconds doesn't
   * re-announce the same chat on every tick.
   */
  function adoptInvitedConversation(conversationId) {
    if (!conversationId || conversationId === state.conversationId) return;
    state.conversationId = conversationId;
    localStorage.setItem(storagePrefix + "conversationId", conversationId);
    if (state.socket) state.socket.emit("conversation.join", { conversationId: conversationId });
    loadHistory();
    openPanel();
    widgetEmit("chatStarted", { conversationId: conversationId });
  }

  // Track every visitor on the site (even if they never open the chat), so agents can see
  // who is live and on which page — and keep the socket connected for everyone too, not only
  // visitors who have opened the panel, so a proactive "Start chat" from Traffic reaches them
  // the moment it's sent rather than on their next heartbeat.
  ensureSession()
    .then(function () {
      sendHeartbeat();
      connectSocket();
      setInterval(function () {
        if (document.visibilityState !== "hidden") sendHeartbeat();
      }, 25000);
    })
    .catch(function () {});

  function connectSocket() {
    if (!state.sessionToken || state.socket || !window.io) {
      if (!window.io) loadSocketClient();
      return;
    }

    state.socket = window.io(socketOrigin + "/chat", {
      transports: ["websocket"],
      auth: {
        widgetKey: widgetKey,
        sessionToken: state.sessionToken,
        visitor: true
      }
    });
    state.socket.on("chat.ready", function () {
      if (state.conversationId) {
        state.socket.emit("conversation.join", { conversationId: state.conversationId });
      }
    });
    state.socket.on("message.created", function (payload) {
      if (!payload || !payload.message || payload.message.conversationId !== state.conversationId) return;
      hideAgentTyping();
      renderMessage(payload.message);
    });
    state.socket.on("typing.updated", function (payload) {
      if (!payload || payload.conversationId !== state.conversationId) return;
      if (payload.senderType === "AGENT") {
        if (payload.isTyping) showAgentTyping();
        else hideAgentTyping();
      }
    });
    // An agent started this one from Traffic, before the visitor asked for anything — open
    // the panel for them rather than leaving it in a bubble they have no reason to click.
    state.socket.on("conversation.invited", function (payload) {
      if (!payload || !payload.conversation || state.conversationId === payload.conversation.id) return;
      state.conversationId = payload.conversation.id;
      localStorage.setItem(storagePrefix + "conversationId", state.conversationId);
      state.socket.emit("conversation.join", { conversationId: state.conversationId });
      openPanel();
      if (payload.message) renderMessage(payload.message);
      widgetEmit("chatStarted", { conversationId: state.conversationId });
    });
  }

  function showAgentTyping() {
    if (document.querySelector(".lcw-typing")) return;
    var el = document.createElement("div");
    el.className = "lcw-msg lcw-agent lcw-typing";
    el.textContent = "typing…";
    messages.appendChild(el);
    messages.scrollTop = messages.scrollHeight;
  }

  function hideAgentTyping() {
    var el = document.querySelector(".lcw-typing");
    if (el) el.remove();
  }

  function loadSocketClient() {
    if (document.querySelector("script[data-lcw-socket-client]")) return;
    var socketScript = document.createElement("script");
    socketScript.async = true;
    socketScript.src = socketOrigin + "/socket.io/socket.io.js";
    socketScript.setAttribute("data-lcw-socket-client", "true");
    socketScript.onload = connectSocket;
    document.head.appendChild(socketScript);
  }

  function sendMessage(body) {
    trackGtm("livechat_message_sent");
    ensureReady().then(function () {
      if (!state.conversationId) {
        var chatMeta = { pageUrl: window.location.href };
        if (state.preChatAnswers) chatMeta.preChat = state.preChatAnswers;
        var createBody = {
          sessionToken: state.sessionToken,
          body: body,
          subject: "Website chat",
          metadata: chatMeta
        };
        if (state.visitorName) createBody.name = state.visitorName;
        if (state.visitorEmail) createBody.email = state.visitorEmail;
        return fetchJson("/widgets/public/" + encodeURIComponent(widgetKey) + "/conversations", {
          method: "POST",
          body: createBody
        }).then(function (result) {
          state.conversationId = result.conversation.id;
          localStorage.setItem(storagePrefix + "conversationId", state.conversationId);
          widgetEmit("chatStarted", { conversationId: state.conversationId });
          renderMessage(result.message);
          trackGtm("livechat_conversation_started");
          if (state.socket) state.socket.emit("conversation.join", { conversationId: state.conversationId });
          // The server may post bot replies (disclaimer / AI receptionist) while
          // creating the conversation — before we joined the room — so those
          // broadcasts are missed. Fetch history to catch them (renderMessage
          // dedupes by id); refetch shortly after in case the AI reply lands late.
          loadHistory();
          setTimeout(loadHistory, 1500);
          setTimeout(loadHistory, 4000);
        });
      }

      return fetchJson("/widgets/public/" + encodeURIComponent(widgetKey) + "/conversations/" + encodeURIComponent(state.conversationId) + "/messages", {
        method: "POST",
        body: {
          sessionToken: state.sessionToken,
          body: body,
          idempotencyKey: "visitor-" + Date.now() + "-" + Math.random().toString(36).slice(2)
        }
      }).then(renderMessage);
    }).catch(function () {
      addSystem("Message could not be sent. Please try again.");
    });
  }

  function loadHistory() {
    if (!state.conversationId || !state.sessionToken) return;
    fetchJson("/widgets/public/" + encodeURIComponent(widgetKey) + "/conversations/" + encodeURIComponent(state.conversationId) + "/messages?sessionToken=" + encodeURIComponent(state.sessionToken))
      .then(function (items) { items.forEach(renderMessage); })
      .catch(function () {});
  }

  /** "Sarah · Support" with a photo, above the first of that agent's replies. */
  function buildAgentTag(agent) {
    var row = document.createElement("div");
    row.className = "lcw-agent-tag";
    if (agent.avatarUrl) {
      var photo = document.createElement("img");
      photo.className = "lcw-agent-photo";
      photo.src = agent.avatarUrl;
      photo.alt = "";
      photo.onerror = function () { this.remove(); };
      row.appendChild(photo);
    } else {
      var circle = document.createElement("span");
      circle.className = "lcw-agent-photo lcw-agent-initial";
      circle.textContent = agent.name.charAt(0).toUpperCase();
      row.appendChild(circle);
    }
    var who = document.createElement("span");
    who.textContent = agent.title ? agent.name + " · " + agent.title : agent.name;
    row.appendChild(who);
    return row;
  }

  function renderMessage(message) {
    if (!message || state.renderedMessageIds[message.id]) return;
    state.renderedMessageIds[message.id] = true;
    widgetEmit("message", {
      id: message.id,
      from: message.senderType === "VISITOR" ? "visitor" : "agent",
      text: message.body || "",
      agent: message.agent || null
    });
    // Rich carousel: several cards the visitor can swipe through.
    var carousel = message.metadata && message.metadata.carousel;
    if (carousel && carousel.cards && carousel.cards.length) {
      messages.appendChild(buildCarousel(carousel.cards));
      messages.scrollTop = messages.scrollHeight;
      if (message.senderType === "AGENT") { maybeShowRating(); }
      return;
    }
    var card = message.metadata && message.metadata.productCard;
    if (card && typeof card === "object") {
      messages.appendChild(buildProductCard(card));
      messages.scrollTop = messages.scrollHeight;
      if (message.senderType === "AGENT") { maybeShowRating(); }
      return;
    }
    // Who is answering. Shown once per run of replies, not on every bubble.
    if (message.senderType === "AGENT" && message.agent && message.agent.name) {
      if (state.lastAgentShown !== message.agent.name) {
        state.lastAgentShown = message.agent.name;
        messages.appendChild(buildAgentTag(message.agent));
      }
    } else if (message.senderType === "VISITOR") {
      state.lastAgentShown = null;
    }
    var bubble = document.createElement("div");
    bubble.className = "lcw-msg " + (message.senderType === "VISITOR" ? "lcw-visitor" : "lcw-agent");
    var attachment = message.metadata && message.metadata.attachment;
    if (attachment && attachment.url) {
      var link = document.createElement("a");
      link.className = "lcw-file";
      link.href = String(attachment.url);
      link.target = "_blank";
      link.rel = "noopener";
      link.textContent = "📎 " + String(attachment.fileName || "Attachment");
      bubble.appendChild(link);
      if (String(attachment.mimeType || "").indexOf("image/") === 0) {
        var preview = document.createElement("img");
        preview.className = "lcw-file-img";
        preview.src = String(attachment.url);
        preview.alt = String(attachment.fileName || "Attachment");
        bubble.appendChild(preview);
      }
    } else {
      bubble.textContent = message.body || "Attachment";
    }
    messages.appendChild(bubble);
    // Chatbot question: show its options as buttons; tapping one sends it as a normal reply.
    var choices = message.metadata && message.metadata.choices;
    if (choices && choices.length) { renderChoices(choices); }
    messages.scrollTop = messages.scrollHeight;
    if (message.senderType === "AGENT") { maybeShowRating(); reportRead(); }
    // Any real message resets the quiet timer.
    state.inactivityShown = false;
    resetInactivityTimer();
  }

  // Chatbot flow: buttons under a question. Tapping one sends the label as the visitor's answer.
  function renderChoices(choices) {
    var old = root.querySelector(".lcw-choices");
    if (old) old.remove();
    var wrap = document.createElement("div");
    wrap.className = "lcw-choices";
    wrap.style.cssText = "display:flex;flex-wrap:wrap;gap:6px;align-self:flex-start;max-width:82%;margin-top:2px";
    choices.slice(0, 10).forEach(function (label) {
      var b = document.createElement("button");
      b.type = "button";
      b.textContent = String(label);
      b.style.cssText = "border:1px solid var(--lcw-accent,#0067FF);background:transparent;color:inherit;border-radius:999px;padding:7px 13px;font-size:12px;font-weight:700;cursor:pointer";
      b.addEventListener("click", function () { wrap.remove(); sendMessage(String(label)); });
      wrap.appendChild(b);
    });
    messages.appendChild(wrap);
  }

  // A row of cards the visitor scrolls sideways — products, plans, articles.
  function buildCarousel(cards) {
    var rail = document.createElement("div");
    rail.className = "lcw-carousel";
    rail.style.cssText = "align-self:stretch;display:flex;gap:8px;overflow-x:auto;padding-bottom:4px";
    cards.slice(0, 10).forEach(function (item) {
      var card = document.createElement("div");
      card.style.cssText = "flex:0 0 165px;background:#fff;color:#111;border:1px solid #e4e4e8;border-radius:12px;overflow:hidden";
      if (item.image) {
        var img = document.createElement("img");
        img.src = String(item.image);
        img.alt = String(item.title || "");
        img.style.cssText = "width:100%;height:92px;object-fit:cover;display:block";
        card.appendChild(img);
      }
      var pad = document.createElement("div");
      pad.style.cssText = "padding:9px 10px";
      var title = document.createElement("div");
      title.textContent = String(item.title || "");
      title.style.cssText = "font-size:12px;font-weight:700;line-height:1.3";
      pad.appendChild(title);
      if (item.subtitle) {
        var sub = document.createElement("div");
        sub.textContent = String(item.subtitle);
        sub.style.cssText = "font-size:11px;color:#6b6b72;margin-top:3px;line-height:1.35";
        pad.appendChild(sub);
      }
      if (item.buttonLabel) {
        var btn = document.createElement(item.buttonUrl ? "a" : "button");
        btn.textContent = String(item.buttonLabel);
        btn.style.cssText = "display:block;margin-top:8px;text-align:center;border:0;border-radius:8px;padding:7px 8px;font-size:11px;font-weight:700;cursor:pointer;background:var(--lcw-accent,#0067FF);color:var(--lcw-on-accent,#fff);text-decoration:none";
        if (item.buttonUrl) {
          btn.href = String(item.buttonUrl);
          btn.target = "_blank";
          btn.rel = "noopener noreferrer";
        } else {
          btn.type = "button";
          btn.addEventListener("click", function () { sendMessage(String(item.title || item.buttonLabel)); });
        }
        pad.appendChild(btn);
      }
      card.appendChild(pad);
      rail.appendChild(card);
    });
    return rail;
  }

  // Ecommerce: render an agent-sent product recommendation as a rich card.
  function buildProductCard(card) {
    var wrap = document.createElement("div");
    wrap.className = "lcw-msg lcw-agent lcw-product";
    wrap.style.cssText = "padding:0;overflow:hidden;background:#fff;color:#111;border:1px solid #e4e4e8";
    if (card.image) {
      var img = document.createElement("img");
      img.src = String(card.image);
      img.alt = String(card.title || "Product");
      img.style.cssText = "width:100%;height:120px;object-fit:cover;display:block";
      wrap.appendChild(img);
    }
    var body = document.createElement("div");
    body.style.cssText = "padding:10px 12px";
    var title = document.createElement("div");
    title.style.cssText = "font-weight:700;font-size:13px";
    title.textContent = String(card.title || "Product");
    body.appendChild(title);
    if (card.description) {
      var desc = document.createElement("div");
      desc.style.cssText = "font-size:12px;color:#666;margin-top:3px";
      desc.textContent = String(card.description);
      body.appendChild(desc);
    }
    var row = document.createElement("div");
    row.style.cssText = "display:flex;align-items:center;justify-content:space-between;margin-top:8px;gap:8px";
    if (card.price) {
      var price = document.createElement("span");
      price.style.cssText = "font-weight:700;font-size:14px";
      price.textContent = String(card.price);
      row.appendChild(price);
    }
    if (card.url) {
      var link = document.createElement("a");
      link.href = String(card.url);
      link.target = "_blank";
      link.rel = "noopener";
      link.textContent = card.buttonLabel ? String(card.buttonLabel) : "View";
      link.style.cssText = "background:var(--lcw-accent,#0067FF);color:var(--lcw-on-accent,#fff);font-weight:700;font-size:12px;text-decoration:none;padding:6px 12px;border-radius:8px";
      row.appendChild(link);
    }
    body.appendChild(row);
    wrap.appendChild(body);
    return wrap;
  }

  // CSAT: once an agent has replied, let the visitor rate the chat 👍/👎.
  function maybeShowRating() {
    if (!state.conversationId) return;
    if (localStorage.getItem(storagePrefix + "rated:" + state.conversationId)) return;
    if (root.querySelector(".lcw-rate")) return;
    var bar = document.createElement("div");
    bar.className = "lcw-rate";
    bar.style.cssText = "align-self:center;background:#2f2f36;border-radius:12px;padding:9px 13px;font-size:12px;color:#cfcfd6;display:flex;align-items:center;gap:8px;margin-top:4px";
    var label = document.createElement("span");
    label.textContent = "How was this chat?";
    bar.appendChild(label);
    ["good", "bad"].forEach(function (r) {
      var b = document.createElement("button");
      b.type = "button";
      b.textContent = r === "good" ? "\u{1F44D}" : "\u{1F44E}";
      b.style.cssText = "border:0;background:#3a3a42;border-radius:8px;padding:5px 9px;font-size:15px;cursor:pointer";
      b.onclick = function () { submitRating(r, bar); };
      bar.appendChild(b);
    });
    messages.appendChild(bar);
    messages.scrollTop = messages.scrollHeight;
  }

  function submitRating(rating, bar) {
    if (!state.conversationId || !state.sessionToken) return;
    fetchJson("/widgets/public/" + encodeURIComponent(widgetKey) + "/conversations/" + encodeURIComponent(state.conversationId) + "/rate", {
      method: "POST",
      body: { sessionToken: state.sessionToken, rating: rating }
    }).then(function () {
      localStorage.setItem(storagePrefix + "rated:" + state.conversationId, "1");
      bar.textContent = rating === "good" ? "Thanks for your feedback! \u{1F60A}" : "Thanks — we'll do better. \u{1F64F}";
      trackGtm("livechat_rated", { rating: rating });
      maybeShowPostChat();
    }).catch(function () {});
  }

  function addSystem(text) {
    var bubble = document.createElement("div");
    bubble.className = "lcw-msg lcw-system";
    bubble.textContent = text;
    messages.appendChild(bubble);
  }

  // ---- visitor file upload ----
  var fileInput = root.querySelector(".lcw-file-input");
  var attachButton = root.querySelector(".lcw-attach");
  if (attachButton && fileInput) {
    attachButton.addEventListener("click", function () {
      if (!state.conversationId) {
        addSystem("Start the chat first, then you can send a file.");
        return;
      }
      fileInput.click();
    });
    fileInput.addEventListener("change", function () {
      var file = fileInput.files && fileInput.files[0];
      fileInput.value = "";
      if (!file || !state.conversationId || !state.sessionToken) return;
      if (file.size > 10 * 1024 * 1024) {
        addSystem("That file is larger than 10 MB.");
        return;
      }
      var form = new FormData();
      form.append("file", file);
      form.append("sessionToken", state.sessionToken);
      attachButton.disabled = true;
      fetch(apiBase + "/widgets/public/" + encodeURIComponent(widgetKey) + "/conversations/" + encodeURIComponent(state.conversationId) + "/attachments", {
        method: "POST",
        body: form,
        mode: "cors"
      })
        .then(function (response) {
          if (!response.ok) throw new Error("Upload failed");
          return response.json();
        })
        .then(function (message) { renderMessage(message); })
        .catch(function () { addSystem("The file could not be sent."); })
        .then(function () { attachButton.disabled = false; });
    });
  }

  // ---- read receipts: tell the agent their messages were seen ----
  var readTimer = null;
  function reportRead() {
    if (!state.conversationId || !state.sessionToken) return;
    if (!container.classList.contains("lcw-open") || document.visibilityState === "hidden") return;
    if (readTimer) return;
    readTimer = setTimeout(function () {
      readTimer = null;
      fetchJson("/widgets/public/" + encodeURIComponent(widgetKey) + "/conversations/" + encodeURIComponent(state.conversationId) + "/read", {
        method: "POST",
        body: { sessionToken: state.sessionToken }
      }).catch(function () {});
    }, 400);
  }
  document.addEventListener("visibilitychange", reportRead);

  function fetchJson(path, options) {
    options = options || {};
    return fetch(apiBase + path, {
      method: options.method || "GET",
      headers: options.body ? { "content-type": "application/json" } : undefined,
      body: options.body ? JSON.stringify(options.body) : undefined,
      mode: "cors"
    }).then(function (response) {
      if (!response.ok) throw new Error("Request failed");
      return response.json();
    });
  }
})();
`;
}

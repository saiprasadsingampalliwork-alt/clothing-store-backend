import { createHash, randomBytes } from "crypto";
import { BadRequestException, Body, Controller, ForbiddenException, Get, Inject, NotFoundException, Param, Patch, Post, Req, UnauthorizedException } from "@nestjs/common";
import type { ChatConversation, ChatMessage, Customer } from "@prisma/client";
import type { Request } from "express";
import { actorFrom, customerFrom } from "./auth";
import { PrismaService } from "./prisma.service";
import { RateLimit } from "./rate-limit";

const MAX_BODY = 2000;
const HISTORY = 200;

const startsPerVisitor = new RateLimit(5, 60 * 60 * 1000, "Too many new chats from here. Try again in a while.");
const messagesPerVisitor = new RateLimit(30, 5 * 60 * 1000, "You are sending messages too quickly. Wait a moment and try again.");

// Who is typing right now. Short-lived and kept in memory, like the rate limits.
const TYPING_MS = 5000;
const typing = new Map<string, { author: string; until: number }>();

function setTyping(id: string, sender: "customer" | "staff", author: string, on: boolean) {
  const now = Date.now();
  if (typing.size > 1000) for (const [key, value] of typing) if (value.until <= now) typing.delete(key);
  if (on) typing.set(`${id}:${sender}`, { author, until: now + TYPING_MS });
  else typing.delete(`${id}:${sender}`);
}

function typingBy(id: string, sender: "customer" | "staff") {
  const entry = typing.get(`${id}:${sender}`);
  if (!entry) return null;
  if (entry.until <= Date.now()) {
    typing.delete(`${id}:${sender}`);
    return null;
  }
  return entry.author;
}

@Controller("chat")
export class ChatController {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  @Get("me")
  async mine(@Req() req: Request) {
    const { conversation, claimed } = await this.shopper(req);
    return { conversation: conversation ? await this.thread(conversation) : null, claimed };
  }

  @Post("me/messages")
  async send(@Req() req: Request, @Body() body: { body?: unknown; name?: unknown; email?: unknown }) {
    const text = cleanBody(body?.body);
    const { customer, conversation, claimed } = await this.shopper(req);
    if (customer?.blocked) throw new ForbiddenException("This account is blocked. Write to the studio if this is a mistake.");
    const visitor = req.ip || "unknown";
    messagesPerVisitor.take(customer ? `customer:${customer.id}` : visitor);

    let target = conversation;
    let guestKey: string | undefined;
    if (!target && customer) {
      target = await this.prisma.chatConversation.upsert({
        where: { customerId: customer.id },
        create: { customerId: customer.id, name: customer.name, email: customer.email },
        update: {},
      });
    } else if (!target) {
      const name = cleanText(body?.name, 80);
      const email = cleanText(body?.email, 160).toLowerCase();
      if (!name) throw new BadRequestException("Enter your name.");
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new BadRequestException("Enter a valid email address.");
      startsPerVisitor.take(visitor);
      guestKey = randomBytes(24).toString("base64url");
      target = await this.prisma.chatConversation.create({ data: { guestKeyHash: hashKey(guestKey), name, email } });
    }

    const author = customer?.name ?? target.name;
    const updated = await this.append(target.id, "customer", author, text, customer ? { name: customer.name, email: customer.email } : {});
    return { conversation: await this.thread(updated), guestKey, claimed };
  }

  @Post("me/read")
  async readMine(@Req() req: Request, @Body() body: { upTo?: unknown }) {
    const { conversation } = await this.shopper(req);
    if (conversation) await this.markRead(conversation.id, "staff", body?.upTo);
    return { ok: true };
  }

  @Post("me/typing")
  async typeMine(@Req() req: Request, @Body() body: { typing?: unknown }) {
    const { customer, conversation } = await this.shopper(req);
    if (conversation && !customer?.blocked) setTyping(conversation.id, "customer", customer?.name ?? conversation.name, body?.typing !== false);
    return { ok: true };
  }

  @Get("unread")
  async unread(@Req() req: Request) {
    await this.requireDesk(req);
    const count = await this.prisma.chatConversation.count({ where: { staffUnread: { gt: 0 } } });
    return { count };
  }

  @Get("conversations")
  async list(@Req() req: Request) {
    await this.requireDesk(req);
    const rows = await this.prisma.chatConversation.findMany({ orderBy: { lastMessageAt: "desc" }, take: 300 });
    return rows.map(summary);
  }

  @Get("conversations/:id")
  async one(@Req() req: Request, @Param("id") id: string) {
    await this.requireDesk(req);
    return this.thread(await this.find(id));
  }

  @Post("conversations/:id/messages")
  async reply(@Req() req: Request, @Param("id") id: string, @Body() body: { body?: unknown }) {
    const staff = await this.requireDesk(req);
    const text = cleanBody(body?.body);
    await this.find(id);
    return this.thread(await this.append(id, "staff", staff.name, text));
  }

  @Post("conversations/:id/read")
  async read(@Req() req: Request, @Param("id") id: string, @Body() body: { upTo?: unknown }) {
    await this.requireDesk(req);
    await this.find(id);
    await this.markRead(id, "customer", body?.upTo);
    return { ok: true };
  }

  @Post("conversations/:id/typing")
  async type(@Req() req: Request, @Param("id") id: string, @Body() body: { typing?: unknown }) {
    const staff = await this.requireDesk(req);
    await this.find(id);
    setTyping(id, "staff", staff.name, body?.typing !== false);
    return { ok: true };
  }

  @Patch("conversations/:id")
  async update(@Req() req: Request, @Param("id") id: string, @Body() body: { status?: unknown }) {
    await this.requireDesk(req);
    const status = body?.status;
    if (status !== "open" && status !== "closed") throw new BadRequestException("Choose open or closed.");
    await this.find(id);
    const updated = await this.prisma.chatConversation.update({ where: { id }, data: { status } });
    return this.thread(updated);
  }

  private async shopper(req: Request): Promise<{ customer: Customer | null; conversation: ChatConversation | null; claimed: boolean }> {
    const guestKey = req.header("x-chat-key")?.trim();
    const guest = guestKey ? await this.prisma.chatConversation.findUnique({ where: { guestKeyHash: hashKey(guestKey) } }) : null;

    if (!req.header("x-customer-token")) return { customer: null, conversation: guest, claimed: false };
    const actor = customerFrom(req);
    if (!actor || actor.kind !== "customer") throw new UnauthorizedException("Sign in again to chat with the studio.");
    const customer = await this.prisma.customer.findUnique({ where: { email: actor.email } });
    if (!customer) throw new UnauthorizedException("Sign in again to chat with the studio.");

    const own = await this.prisma.chatConversation.findUnique({ where: { customerId: customer.id } });
    if (!guest || customer.blocked) return { customer, conversation: own, claimed: false };
    try {
      return { customer, conversation: await this.claim(customer, own, guest), claimed: true };
    } catch (error) {
      // Another request from the same shopper may have claimed it first.
      const current = await this.prisma.chatConversation.findUnique({ where: { customerId: customer.id } });
      if (!current) throw error;
      return { customer, conversation: current, claimed: true };
    }
  }

  /** A guest who signs in keeps the chat they started. */
  private async claim(customer: Customer, own: ChatConversation | null, guest: ChatConversation) {
    if (!own) {
      return this.prisma.chatConversation.update({
        where: { id: guest.id },
        data: { customerId: customer.id, guestKeyHash: null, name: customer.name, email: customer.email },
      });
    }
    const latest = guest.lastMessageAt > own.lastMessageAt ? guest : own;
    const [, merged] = await this.prisma.$transaction([
      this.prisma.chatMessage.updateMany({ where: { conversationId: guest.id }, data: { conversationId: own.id } }),
      this.prisma.chatConversation.update({
        where: { id: own.id },
        data: {
          staffUnread: { increment: guest.staffUnread },
          customerUnread: { increment: guest.customerUnread },
          lastMessage: latest.lastMessage,
          lastSender: latest.lastSender,
          lastMessageAt: latest.lastMessageAt,
          status: own.status === "open" || guest.status === "open" ? "open" : "closed",
        },
      }),
      this.prisma.chatConversation.delete({ where: { id: guest.id } }),
    ]);
    return merged;
  }

  private async append(id: string, sender: "customer" | "staff", author: string, body: string, extra: { name?: string; email?: string } = {}) {
    const now = new Date();
    const [, updated] = await this.prisma.$transaction([
      this.prisma.chatMessage.create({ data: { conversationId: id, sender, author, body, createdAt: now } }),
      this.prisma.chatConversation.update({
        where: { id },
        data: {
          ...extra,
          lastMessage: body.slice(0, 140),
          lastSender: sender,
          lastMessageAt: now,
          ...(sender === "customer"
            ? { status: "open", staffUnread: { increment: 1 }, customerUnread: 0 }
            : { customerUnread: { increment: 1 }, staffUnread: 0 }),
        },
      }),
    ]);
    setTyping(id, sender, author, false);
    return updated;
  }

  /** Marks messages from `from` read up to the newest one the reader actually saw. */
  private async markRead(id: string, from: "customer" | "staff", upTo: unknown) {
    const seen = typeof upTo === "string" ? new Date(upTo) : new Date();
    const after = Number.isNaN(seen.getTime()) ? new Date() : seen;
    const left = await this.prisma.chatMessage.count({ where: { conversationId: id, sender: from, createdAt: { gt: after } } });
    await this.prisma.chatConversation.update({
      where: { id },
      data: from === "customer" ? { staffUnread: left } : { customerUnread: left },
    });
  }

  private async find(id: string) {
    const row = await this.prisma.chatConversation.findUnique({ where: { id } });
    if (!row) throw new NotFoundException("That conversation was not found.");
    return row;
  }

  private async thread(row: ChatConversation) {
    const messages = await this.prisma.chatMessage.findMany({
      where: { conversationId: row.id },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: HISTORY,
    });
    return {
      ...summary(row),
      messages: messages.reverse().map(publicMessage),
      typing: { customer: typingBy(row.id, "customer"), staff: typingBy(row.id, "staff") },
    };
  }

  private async requireDesk(req: Request) {
    const actor = actorFrom(req);
    if (!actor || actor.kind !== "staff") throw new UnauthorizedException("Staff sign-in is required.");
    const member = await this.prisma.staff.findUnique({ where: { email: actor.email } });
    if (!member) throw new UnauthorizedException("Staff sign-in is required.");
    if (member.role !== "Owner" && member.role !== "Order and support") {
      throw new ForbiddenException("Only the owner or order and support staff can read customer messages.");
    }
    return member;
  }
}

function hashKey(key: string) {
  return createHash("sha256").update(key).digest("hex");
}

function cleanText(value: unknown, max: number) {
  return typeof value === "string" ? value.replace(/\0/g, "").trim().slice(0, max) : "";
}

function cleanBody(value: unknown) {
  const text = typeof value === "string" ? value.replace(/\0/g, "").trim() : "";
  if (!text) throw new BadRequestException("Write a message first.");
  if (text.length > MAX_BODY) throw new BadRequestException(`Keep messages under ${MAX_BODY} characters.`);
  return text;
}

function summary(row: ChatConversation) {
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    guest: !row.customerId,
    status: row.status,
    staffUnread: row.staffUnread,
    customerUnread: row.customerUnread,
    lastMessage: row.lastMessage,
    lastSender: row.lastSender,
    lastMessageAt: row.lastMessageAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
  };
}

function publicMessage(message: ChatMessage) {
  return {
    id: message.id,
    sender: message.sender,
    author: message.author,
    body: message.body,
    createdAt: message.createdAt.toISOString(),
  };
}

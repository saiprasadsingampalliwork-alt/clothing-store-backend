import { BadRequestException, Body, Controller, Get, HttpException, HttpStatus, Inject, Post, Req, ServiceUnavailableException } from "@nestjs/common";
import type { Request } from "express";
import { onSaleWhere } from "./audiences";
import { PrismaService } from "./prisma.service";
import { RateLimit } from "./rate-limit";

/**
 * A shopping assistant: an open model, reached through any OpenAI-compatible API (NVIDIA, Groq, OpenRouter, ...),
 * that looks things up with tools and never invents products. It only suggests; the shopper clicks to add to the bag or go to a page.
 * It is stateless: the browser sends the recent turns each time, so nothing is stored and no migration is needed.
 */
const MAX_TURNS = 12;
const MAX_CHARS = 1000;
const MAX_STEPS = 4;
const perVisitor = new RateLimit(20, 10 * 60 * 1000, "You are asking quickly. Give it a moment and try again.");

let dayKey = "";
let dayCount = 0;
function countToday() {
  const today = new Date().toISOString().slice(0, 10);
  if (today !== dayKey) {
    dayKey = today;
    dayCount = 0;
  }
  const cap = Number(process.env.ASSISTANT_DAILY_LIMIT ?? 300);
  if (dayCount >= cap) throw new HttpException("The assistant has reached its limit for today. Write to the studio instead.", HttpStatus.TOO_MANY_REQUESTS);
  dayCount += 1;
}

type Turn = { role: "user" | "assistant"; content: string };
type ToolCall = { id: string; function: { name: string; arguments: string } };
type ModelMessage =
  | { role: "system" | "user" | "assistant"; content: string | null; tool_calls?: ToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

type Row = {
  slug: string;
  name: string;
  price: number;
  salePrice: number | null;
  saleStart: string;
  saleEnd: string;
  category: string;
  gender: string;
  fabric: string;
  styles: string[];
  description: string;
  rating: number;
  colors: unknown;
  stock: unknown;
  photos: unknown;
};

export type AssistantProduct = { slug: string; name: string; price: number; category: string; image: string; sizes: string[] };
export type AssistantAction = { type: "add_to_bag"; slug: string; color: string; size: string; label: string } | { type: "go"; href: string; label: string };

const SYSTEM = `You are the shopping assistant for Earthen, an Indian clothing store. Prices are in rupees (₹).
Help shoppers find pieces, choose colour and size, and get to checkout.
- Use search_products to find items and get_product for details. Never name a product, price, colour, size or stock level that a tool did not return.
- Ask at most one short question when a request is too vague; otherwise search straight away.
- Keep replies short (two or three sentences). Do not list products in text: product cards are shown automatically beside your reply, so just say why they fit.
- To let the shopper add something, call suggest_add_to_bag with an exact colour and a size that is in stock. To take them somewhere, call navigate. These show as buttons; the shopper clicks them.
- When they are ready to pay, navigate to checkout. Never ask for card numbers, addresses, phone numbers or passwords.
- For order status, returns, refunds or anything you cannot answer from the tools, tell them to use "Talk to the studio" in this chat.
- Stay on shopping for this store. Politely decline anything else.
- You cannot add anything to the bag yourself. Never say you added it or that they are at checkout; say the button is below for them to tap.
- Write plain text only: no markdown, bold, bullet lists or emoji.`;

const TOOLS = [
  {
    type: "function",
    function: {
      name: "search_products",
      description: "Search the catalogue. Returns up to 5 matching pieces with colours and the sizes in stock.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Words like 'linen shirt' or 'warm sweatshirt'" },
          category: { type: "string", description: "Category, like tops or bottoms" },
          audience: { type: "string", description: "women, men, unisex, kids or baby" },
          max_price: { type: "number", description: "Highest price in rupees" },
          size: { type: "string", description: "A size that must be in stock, like M" },
          color: { type: "string" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_product",
      description: "Full details for one piece: description, fabric, fit, colours and sizes in stock.",
      parameters: { type: "object", properties: { slug: { type: "string" } }, required: ["slug"] },
    },
  },
  {
    type: "function",
    function: {
      name: "suggest_add_to_bag",
      description: "Offer the shopper an 'Add to bag' button for one piece in a colour and size that is in stock.",
      parameters: {
        type: "object",
        properties: { slug: { type: "string" }, color: { type: "string" }, size: { type: "string" } },
        required: ["slug", "color", "size"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "navigate",
      description: "Offer a button that opens a page.",
      parameters: {
        type: "object",
        properties: { page: { type: "string", enum: ["product", "bag", "checkout", "shop"] }, slug: { type: "string", description: "Needed for page=product" } },
        required: ["page"],
      },
    },
  },
];

@Controller("assistant")
export class AssistantController {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  @Get("status")
  status() {
    return { enabled: Boolean(process.env.ASSISTANT_API_KEY?.trim()) };
  }

  @Post()
  async ask(@Req() req: Request, @Body() body: { messages?: unknown }) {
    const key = process.env.ASSISTANT_API_KEY?.trim();
    if (!key) throw new ServiceUnavailableException("The shopping assistant is not switched on.");
    const turns = cleanTurns(body?.messages);
    perVisitor.take(req.ip || "unknown");
    countToday();

    const catalogue = await this.prisma.product.findMany({ where: await onSaleWhere(this.prisma) });
    const bySlug = new Map(catalogue.map((row) => [row.slug, row as Row]));
    const shown = new Map<string, AssistantProduct>();
    const actions: AssistantAction[] = [];

    const run = (name: string, args: Record<string, unknown>) => {
      if (name === "search_products") {
        const found = search([...bySlug.values()], args).slice(0, 5);
        found.forEach((row) => shown.set(row.slug, card(row)));
        return found.map(brief);
      }
      const row = typeof args.slug === "string" ? bySlug.get(args.slug) : undefined;
      if (name === "get_product") {
        if (!row) return { error: "No such product." };
        shown.set(row.slug, card(row));
        return { ...brief(row), description: row.description.slice(0, 400), rating: row.rating };
      }
      if (name === "suggest_add_to_bag") {
        const color = String(args.color ?? "");
        const size = String(args.size ?? "");
        if (!row) return { error: "No such product." };
        if (!stockOf(row, color, size)) return { error: "That colour and size is not in stock. Check get_product for what is available." };
        const exact = colors(row).find((name) => name.toLowerCase() === color.toLowerCase()) ?? color;
        actions.push({ type: "add_to_bag", slug: row.slug, color: exact, size, label: `Add ${row.name} (${exact}, ${size}) to bag` });
        return { ok: true, note: "The shopper will see an Add to bag button." };
      }
      if (name === "navigate") {
        const page = String(args.page ?? "");
        if (page === "product") {
          if (!row) return { error: "No such product." };
          actions.push({ type: "go", href: `/product/${row.slug}`, label: `View ${row.name}` });
        } else if (page === "bag") actions.push({ type: "go", href: "/cart", label: "Open your bag" });
        else if (page === "checkout") actions.push({ type: "go", href: "/checkout", label: "Go to checkout" });
        else if (page === "shop") actions.push({ type: "go", href: "/shop", label: "Browse the shop" });
        else return { error: "Unknown page." };
        return { ok: true, note: "The shopper will see a button." };
      }
      return { error: "Unknown tool." };
    };

    const messages: ModelMessage[] = [{ role: "system", content: SYSTEM }, ...turns];
    let reply = "";
    for (let step = 0; step < MAX_STEPS; step += 1) {
      const answer = await callModel(key, messages, step < MAX_STEPS - 1);
      if (!answer.tool_calls?.length) {
        reply = (answer.content ?? "").trim();
        break;
      }
      messages.push({ role: "assistant", content: answer.content ?? null, tool_calls: answer.tool_calls });
      for (const call of answer.tool_calls) {
        let result: unknown;
        try {
          result = run(call.function.name, JSON.parse(call.function.arguments || "{}"));
        } catch {
          result = { error: "Bad arguments." };
        }
        messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(result) });
      }
    }
    if (!reply) reply = "Here is what I found. Tell me more about what you like and I will narrow it down.";
    return { reply, products: [...shown.values()].slice(0, 4), actions: dedupe(actions).slice(0, 3) };
  }
}

async function callModel(key: string, messages: ModelMessage[], tools: boolean) {
  const base = (process.env.ASSISTANT_BASE_URL?.trim() || "https://integrate.api.nvidia.com/v1").replace(/\/$/, "");
  const model = process.env.ASSISTANT_MODEL?.trim() || "nvidia/nemotron-3.5-lightning-30b-a3b";
  let response: Response;
  try {
    response = await fetch(`${base}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify({ model, messages, temperature: 0.3, max_tokens: 1500, ...(tools ? { tools: TOOLS, tool_choice: "auto" } : {}) }),
      signal: AbortSignal.timeout(45000),
    });
  } catch {
    throw new HttpException("The assistant is taking too long. Try again, or write to the studio.", HttpStatus.BAD_GATEWAY);
  }
  if (!response.ok) {
    console.error(`[assistant] model answered ${response.status}: ${(await response.text()).slice(0, 300)}`);
    const busy = response.status === 429;
    throw new HttpException(busy ? "The assistant is busy right now. Try again in a minute, or write to the studio." : "The assistant is unavailable right now. Write to the studio instead.", HttpStatus.BAD_GATEWAY);
  }
  const data = (await response.json()) as { choices?: { message?: { content?: string | null; tool_calls?: ToolCall[] } }[] };
  return data.choices?.[0]?.message ?? { content: "" };
}

function cleanTurns(value: unknown): Turn[] {
  if (!Array.isArray(value)) throw new BadRequestException("Send the conversation as a list of messages.");
  const turns = value
    .filter((item): item is Turn => Boolean(item) && (item.role === "user" || item.role === "assistant") && typeof item.content === "string" && item.content.trim() !== "")
    .map((item) => ({ role: item.role, content: item.content.replace(/\0/g, "").trim().slice(0, MAX_CHARS) }))
    .slice(-MAX_TURNS);
  if (!turns.length || turns[turns.length - 1].role !== "user") throw new BadRequestException("Write a message first.");
  return turns;
}

function colors(row: Row) {
  return (Array.isArray(row.colors) ? (row.colors as { name?: unknown }[]) : []).map((entry) => String(entry?.name ?? "")).filter(Boolean);
}

function stockOf(row: Row, color: string, size: string) {
  const stock = (row.stock ?? {}) as Record<string, number>;
  const exact = colors(row).find((name) => name.toLowerCase() === color.toLowerCase());
  return exact ? (stock[`${exact}|${size}`] ?? 0) > 0 : false;
}

function sizesInStock(row: Row, color?: string) {
  const stock = (row.stock ?? {}) as Record<string, number>;
  const sizes = new Set<string>();
  for (const [key, units] of Object.entries(stock)) {
    const [name, size] = key.split("|");
    if (units > 0 && (!color || name.toLowerCase() === color.toLowerCase())) sizes.add(size);
  }
  return [...sizes];
}

function priceNow(row: Row) {
  const today = new Date().toISOString().slice(0, 10);
  const live = row.salePrice !== null && row.salePrice > 0 && (!row.saleStart || row.saleStart <= today) && (!row.saleEnd || row.saleEnd >= today);
  return live ? (row.salePrice as number) : row.price;
}

function brief(row: Row) {
  return { slug: row.slug, name: row.name, price: priceNow(row), category: row.category, audience: row.gender, fabric: row.fabric, colors: colors(row), sizes_in_stock: sizesInStock(row) };
}

function card(row: Row): AssistantProduct {
  const photos = Array.isArray(row.photos) ? (row.photos as { src?: unknown }[]) : [];
  return { slug: row.slug, name: row.name, price: priceNow(row), category: row.category, image: typeof photos[0]?.src === "string" ? photos[0].src : "", sizes: sizesInStock(row) };
}

function search(rows: Row[], args: Record<string, unknown>) {
  const words = String(args.query ?? "").toLowerCase().split(/[^a-z0-9]+/).filter((word) => word.length > 1);
  const category = String(args.category ?? "").toLowerCase();
  const audience = String(args.audience ?? "").toLowerCase();
  const color = String(args.color ?? "").toLowerCase();
  const size = String(args.size ?? "");
  const max = Number(args.max_price);
  return rows
    .filter((row) => !category || row.category.toLowerCase().includes(category) || category.includes(row.category.toLowerCase()))
    .filter((row) => !audience || row.gender.toLowerCase() === audience || row.gender === "unisex")
    .filter((row) => !color || colors(row).some((name) => name.toLowerCase().includes(color)))
    .filter((row) => !size || sizesInStock(row).some((entry) => entry.toLowerCase() === size.toLowerCase()))
    .filter((row) => !Number.isFinite(max) || max <= 0 || priceNow(row) <= max)
    .filter((row) => sizesInStock(row).length > 0)
    .map((row) => {
      const text = `${row.name} ${row.category} ${row.fabric} ${row.gender} ${row.styles.join(" ")} ${colors(row).join(" ")} ${row.description}`.toLowerCase();
      return { row, score: words.reduce((sum, word) => sum + (text.includes(word) ? (row.name.toLowerCase().includes(word) ? 3 : 1) : 0), 0) };
    })
    .filter((entry) => !words.length || entry.score > 0)
    .sort((a, b) => b.score - a.score || b.row.rating - a.row.rating)
    .map((entry) => entry.row);
}

function dedupe(actions: AssistantAction[]) {
  const seen = new Set<string>();
  return actions.filter((action) => {
    const key = JSON.stringify(action);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

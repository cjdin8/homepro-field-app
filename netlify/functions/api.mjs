// HomePro Field App API: /api/*
import { randomUUID, timingSafeEqual } from "node:crypto";
import { getStore } from "../../lib/blobs.mjs";
import * as ghl from "../../lib/ghl.mjs";
import { sendPacket, sendCustomerCopy, recipients } from "../../lib/mail.mjs";
import { checkPin, issueToken, validToken, sign } from "../../lib/auth.mjs";
import { buildPacket, validate, balance, lastName, fullName, liftSummary, hasFoldingRail, PRODUCTS, VPLS, VPL_FEATURES, EXTRAS, GRAB_BARS } from "../../lib/docs.mjs";

// Exact wording the customer agrees to in person (shown in the app, recorded in GHL, and shown on cjdinsmore.com/sms-consent).
export const SMS_CONSENT_TEXT = "I agree to receive text messages from CJ Dinsmore about my stairlift quote, appointments, installation, and related offers. Msg frequency varies. Msg & data rates may apply. Reply STOP to opt out, HELP for help. Consent is not a condition of purchase.";
const json = (d, status = 200) => Response.json(d, { status });
const fail = (msg, status = 400) => json({ error: msg }, status);
const todayET = () => new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });
const photos = () => getStore({ name: "photos", consistency: "strong" });
const packets = () => getStore({ name: "packets", consistency: "strong" });
// Saved form data per GHL contact, so a quote (or sold deal) can be reopened later in the app.
const saved = () => getStore({ name: "saved-forms", consistency: "strong" });
const money = (n) => Number(n || 0).toLocaleString("en-US", { style: "currency", currency: "USD" });
const isEmail = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(e || "").trim());

/** Keep everything needed to refill the form; never keep signatures. */
function cleanDraft(draft) {
  if (!draft || typeof draft !== "object") return null;
  const { signatures, ...rest } = draft;
  void signatures;
  return rest;
}
async function saveForm(contactId, kind, draft, extra = {}) {
  const dr = cleanDraft(draft);
  if (!contactId || !dr) return null;
  const rec = { kind, savedAt: new Date().toISOString(), draft: { ...dr, contactId }, ...extra };
  await saved().setJSON(String(contactId), rec);
  return rec;
}
function fileLink(req, key) {
  return `${new URL(req.url).origin}/api/file?k=${encodeURIComponent(key)}&s=${sign("file:" + key)}`;
}
const safe = (s) => String(s || "").replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "").slice(0, 40);

const GHL_PRODUCT = {
  sl300: "Harmar SL300",
  is350: "Harmar Indigo IS350", sl600hd: "Harmar SL600HD", hc1000out: "Handicare 1000 Outdoor", helix: "Harmar Helix Curved",
  upmodular: "Harmar UP Modular Curved", freecurve: "Handicare Freecurve", hc4000: "Handicare 4000 Curved",
};

function productsFor(d) {
  const set = new Set((d.lifts || []).map((l) => GHL_PRODUCT[l.product]).filter(Boolean));
  if (d.vpl) set.add("Harmar VPL");
  if (d.extras?.scooter) set.add("Pride Scooter");
  if (d.extras?.liftChair) set.add("Pride Lift Chair");
  if (d.extras?.pollock) set.add("Pollock Elevator");
  return [...set];
}
function oppName(d) {
  const what = (d.lifts || []).map((l) => PRODUCTS[l.product]?.label.replace(/^(Harmar|Handicare) /, "")).join(" + ") || (d.vpl ? d.vpl : "Stairlift");
  return `${fullName(d.customer)} - ${what}`;
}
function dealFields(d, extra = {}) {
  const lifts = d.lifts || [];
  return {
    "Job Number": d.jobNumber || undefined,
    "Sale Date": d.date || todayET(),
    "Install Date": d.installDate || "TBD",
    Products: productsFor(d),
    "Number of Lifts": lifts.length,
    "Contract Price": Number(d.price) || undefined,
    Deposit: Number(d.deposit) || 0,
    "Balance Due": balance(d),
    "Pay Terms": d.payType || undefined,
    "Folding Rail": lifts.length ? (hasFoldingRail(d) ? "Sold" : "Declined") : undefined,
    "Stop on Last Step": d.stopOnLastStep ? "Yes" : "No",
    "Outlet Location": lifts.map((l, i) => `${lifts.length > 1 ? `Lift ${i + 1}: ` : ""}${l.outlet}`).join(" | ") || undefined,
    "Staircase Details": lifts.flatMap((l, i) => liftSummary(l, i)).join("\n") || undefined,
    "Client Height and Weight": d.heightWeight || undefined,
    ...extra,
  };
}

async function loadPhotos(list) {
  const out = [];
  for (const p of list || []) {
    const v = await photos().get(String(p.key || ""), { type: "text" });
    if (v) out.push({ dataUrl: v, caption: p.caption });
  }
  return out;
}

async function savePacket(req, d, pdf) {
  const key = `${safe(d.jobNumber)}/${Date.now()}-${safe(d.jobNumber)}-${safe(lastName(d))}.pdf`;
  await packets().set(key, pdf, { metadata: { name: `${d.jobNumber} ${lastName(d)}.pdf` } });
  return { key, link: fileLink(req, key) };
}

/** Contact + opportunity in GHL. Never throws: returns a log of steps. */
async function syncGhl(d, mode, { packetPdf, packetLink, customerEmail, quoteLink } = {}) {
  const log = [];
  const step = async (name, fn) => { try { const r = await fn(); log.push({ step: name, ok: true }); return r; } catch (e) { log.push({ step: name, ok: false, error: String(e.message || e).slice(0, 400) }); return null; } };
  const contactId = await step("Save customer contact", () => ghl.upsertContact(d.customer));
  if (!contactId) return { log };
  if (d.smsConsent) {
    const when = new Date(d.smsConsentAt || Date.now()).toLocaleString("en-US", { timeZone: "America/New_York", dateStyle: "medium", timeStyle: "short" }) + " ET";
    await step("Record SMS consent", async () => {
      await ghl.addTags(contactId, ["sms-consent"]);
      await ghl.addNote(contactId, `SMS CONSENT (in person, HomePro field app)\nCustomer: ${fullName(d)}\nMobile: ${d.customer.phone || "(none entered)"}\nChecked by customer: ${when}\nRep: CJ Dinsmore\nWording agreed to: "${SMS_CONSENT_TEXT}"`);
    });
  }
  const sales = await step("Find Sales Pipeline", () => ghl.stage(["Sales Pipeline"], mode === "deal" ? ["Sold"] : ["Quoted - Following Up", "Quoted", "Contacted"]));
  let oppId = null, missing = [];
  if (mode === "lead") {
    const r = await step("Save lead opportunity", async () => {
      const existing = sales && await ghl.findOpenOpp(contactId, sales.pipelineId);
      const f = { ...dealFields(d), "Lead Notes": d.leadNotes || d.notes || undefined };
      return existing
        ? ghl.updateOpp(existing.id, { pipelineId: sales.pipelineId, stageId: sales.stageId, value: Number(d.price) || undefined, fieldsByName: f })
        : ghl.createOpp({ contactId, pipelineId: sales.pipelineId, stageId: sales.stageId, name: oppName(d), value: Number(d.price) || 0, fieldsByName: f });
    });
    oppId = r?.id; missing = r?.missing || [];
    await step("Tag contact", () => ghl.addTags(contactId, ["stairlift-lead"]));
    await step("Add note", () => ghl.addNote(contactId, `Lead (in-home quote${d.price ? ` ${money(d.price)}` : ""})${d.leadNotes || d.notes ? `: ${d.leadNotes || d.notes}` : ""}${quoteLink ? `\nQuote packet (unsigned): ${quoteLink}` : ""}\nTo reopen this quote, search the customer's name in the HomePro app.`));
    return { log, contactId, oppId, missing, stage: sales?.stageName };
  }
  // Deal: close out the sales opportunity, open one in the Deal Pipeline
  if (sales) await step("Mark sales opportunity Sold", async () => {
    const existing = await ghl.findOpenOpp(contactId, sales.pipelineId);
    if (existing) await ghl.updateOpp(existing.id, { stageId: sales.stageId, status: "won" });
  });
  const deal = await step("Find Deal Pipeline", () => ghl.stage(["Deal Pipeline", "Deal"], ["Sold - Packet Sent", "Sold"]));
  if (deal) {
    const r = await step("Create deal opportunity", async () => {
      const existing = await ghl.findOpenOpp(contactId, deal.pipelineId);
      const f = dealFields(d, { "Packet Emailed": d._emailed ? "Yes" : "No" });
      return existing
        ? ghl.updateOpp(existing.id, { stageId: deal.stageId, value: Number(d.price), name: oppName(d), fieldsByName: f })
        : ghl.createOpp({ contactId, pipelineId: deal.pipelineId, stageId: deal.stageId, name: oppName(d), value: Number(d.price), fieldsByName: f });
    });
    oppId = r?.id; missing = r?.missing || [];
    if (oppId && packetPdf) {
      await step("Attach job packet", async () => {
        const x = await ghl.attachFile(oppId, "Job Packet", `${safe(d.jobNumber)}-${safe(lastName(d))}.pdf`, packetPdf, "application/pdf");
        if (!x.attached) throw new Error(`${x.error}${x.stored ? " | GHL now holds: " + JSON.stringify(x.stored).slice(0, 300) : ""}`);
        console.log("job packet attached using format:", x.format);
        return x;
      });
    }
  }
  await step("Tag contact", () => ghl.addTags(contactId, ["stairlift-sold"]));
  await step("Add note", () => ghl.addNote(contactId, `SOLD ${d.jobNumber}: ${Number(d.price).toLocaleString("en-US", { style: "currency", currency: "USD" })} ${d.payType}, deposit ${Number(d.deposit || 0).toLocaleString("en-US", { style: "currency", currency: "USD" })}.${packetLink ? `\nJob packet: ${packetLink}` : ""}${customerEmail?.ok ? `\nCustomer copy emailed to ${customerEmail.to}.` : customerEmail?.skipped ? "\nNo customer email on file, so no customer copy was sent." : customerEmail ? `\nCustomer copy NOT sent (${customerEmail.error}).` : ""}`));
  return { log, contactId, oppId, missing, stage: deal?.stageName };
}

function dealErrors(d, photoCount) {
  const e = validate(d);
  if (!d.signatures?.rep) e.push("your signature");
  if (!d.signatures?.owner1) e.push("homeowner signature");
  if (d.customer2 && !d.signatures?.owner2) e.push("second homeowner signature");
  if ((d.lifts || []).length && photoCount < 1) e.push("at least one staircase photo");
  return e;
}

const customerText = (d) => `Hi ${d.customer.first},

Thank you for choosing HomePro Mobility! Attached is a copy of your signed agreement and order for your stairlift${d.jobNumber ? ` (job ${d.jobNumber})` : ""}.

Contract price: ${money(d.price)}
Deposit: ${money(d.deposit)}
Balance due: ${money(balance(d))}
Payment: ${d.payType || ""}
Install date: ${d.installDate || "We'll call you to schedule"}

If you have any questions, just reply to this email or call me at (843) 887-1250.

CJ Dinsmore
HomePro Mobility`;

/** Email the customer their copy (agreement + order sheet; no staircase or ID photos). Never throws. */
async function emailCustomer(d, packetKey) {
  const to = String(d.customer?.email || "").trim();
  if (!isEmail(to)) return { ok: false, skipped: true, reason: "No customer email on file" };
  const filename = `HomePro Mobility agreement - ${safe(lastName(d))}.pdf`;
  const subject = `Your HomePro Mobility stairlift agreement${d.jobNumber ? ` (${d.jobNumber})` : ""}`;
  let pdf;
  try { pdf = await buildPacket(d, { photos: [], idPhoto: null }); }
  catch (e) { return { ok: false, to, error: "Couldn't build the customer copy: " + String(e.message || e).slice(0, 200) }; }
  const key = packetKey ? `${packetKey}.customer.pdf` : null;
  try {
    const r = await sendCustomerCopy({ to, subject, text: customerText(d), filename, pdf });
    if (key) await packets().set(key, pdf, { metadata: { name: filename, to, subject, text: customerText(d), sent: "yes" } }).catch(() => null);
    return { ok: true, to, redirected: r.redirected, test: r.test };
  } catch (e) {
    if (key) await packets().set(key, pdf, { metadata: { name: filename, to, subject, text: customerText(d), sent: "no" } }).catch(() => null);
    return { ok: false, to, error: String(e.message || e).slice(0, 300) };
  }
}

async function handleDeal(req, b, previewOnly) {
  const d = { ...b.deal, date: b.deal?.date || todayET() };
  const ph = await loadPhotos(b.photos);
  const id = b.idPhoto?.key && d.payType === "Finance" ? await photos().get(String(b.idPhoto.key), { type: "text" }) : null;
  if (!previewOnly) {
    const errs = dealErrors(d, ph.length);
    if (errs.length) return fail("Still needed: " + errs.join(", "));
  }
  const pdf = await buildPacket(d, { photos: ph, idPhoto: id });
  if (previewOnly) return new Response(pdf, { headers: { "Content-Type": "application/pdf", "Content-Disposition": `inline; filename="preview.pdf"` } });

  const subject = `${d.jobNumber}: ${lastName(d)}`;
  const saved = await savePacket(req, d, pdf).catch(() => null);
  const link = saved?.link || null;
  let email = { ok: false };
  try {
    const r = await sendPacket({
      subject, filename: `${safe(d.jobNumber)} ${safe(lastName(d))}.pdf`, pdf,
      text: `${subject}\n\nAttached: signed agreement, order sheet and staircase photos${id ? " (with ID for financing)" : ""}.\n\n${fullName(d.customer)}\n${d.customer.address}, ${d.customer.city}, ${d.customer.state} ${d.customer.zip}\n${d.customer.phone || ""}\n\nContract ${Number(d.price).toLocaleString("en-US", { style: "currency", currency: "USD" })} - ${d.payType} - deposit ${Number(d.deposit || 0).toLocaleString("en-US", { style: "currency", currency: "USD" })}\n\nCJ Dinsmore\nHomePro Mobility`,
    });
    email = { ok: true, to: recipients(), subject, test: r.test };
  } catch (e) { email = { ok: false, error: String(e.message || e).slice(0, 300) }; }
  d._emailed = email.ok;
  const customerEmail = await emailCustomer(d, saved?.key);
  const g = await syncGhl(d, "deal", { packetPdf: pdf, packetLink: link, customerEmail });
  if (g.contactId) await saveForm(g.contactId, "deal", b.draft, { jobNumber: d.jobNumber, packetLink: link }).catch(() => null);
  return json({ ok: true, email, customerEmail, link, packetKey: saved?.key || null, subject, oppId: g.oppId || null, ghl: g });
}

async function serveFile(url) {
  const k = url.searchParams.get("k") || "", s = url.searchParams.get("s") || "";
  const want = sign("file:" + k);
  if (s.length !== want.length || !timingSafeEqual(Buffer.from(s), Buffer.from(want))) return new Response("Not found", { status: 404 });
  const e = await packets().getWithMetadata(k, { type: "arrayBuffer" });
  if (!e) return new Response("Not found", { status: 404 });
  const disp = url.searchParams.get("dl") === "1" ? "attachment" : "inline";
  return new Response(e.data, { headers: { "Content-Type": "application/pdf", "Content-Disposition": `${disp}; filename="${e.metadata?.name || "packet.pdf"}"` } });
}

export default async (req) => {
  const url = new URL(req.url);
  const path = url.pathname.replace(/^\/api/, "") || "/";
  try {
    if (path === "/file") return await serveFile(url);
    const body = req.method === "POST" ? await req.json().catch(() => ({})) : {};
    if (path === "/login" && req.method === "POST") {
      if (!checkPin(body.pin)) { await new Promise((r) => setTimeout(r, 700)); return fail("Wrong PIN", 401); }
      return json({ token: issueToken() });
    }
    if (!validToken((req.headers.get("authorization") || "").replace(/^Bearer /, ""))) return fail("Please log in again", 401);

    if (path === "/config") return json({
      today: todayET(), recipients: recipients(),
      products: Object.fromEntries(Object.entries(PRODUCTS).map(([k, v]) => [k, { label: v.label, kind: v.kind }])),
      vpls: VPLS, vplFeatures: Object.fromEntries(Object.entries(VPL_FEATURES).map(([k, v]) => [k, { label: v.label, qty: !!v.qty }])),
      extras: Object.fromEntries(Object.entries(EXTRAS).map(([k, v]) => [k, { label: v.label, qty: !!v.qty }])),
      grabBars: Object.keys(GRAB_BARS).map(Number),
      smsConsentText: SMS_CONSENT_TEXT,
    });
    if (path === "/contacts") { const q = (url.searchParams.get("q") || "").trim(); return json({ contacts: q.length < 2 ? [] : await ghl.searchContacts(q) }); }
    if (path === "/photo" && req.method === "POST") {
      if (!/^data:image\/(jpeg|png);base64,/.test(body.dataUrl || "")) return fail("Not an image");
      if (body.dataUrl.length > 5_500_000) return fail("Photo too large");
      const key = randomUUID();
      await photos().set(key, body.dataUrl);
      return json({ key });
    }
    if (path === "/lead" && req.method === "POST") {
      const d = { ...body.deal, date: body.deal?.date || todayET() };
      if (!d.customer?.first || !d.customer?.last) return fail("Enter the customer's first and last name");
      if (!d.customer?.phone && !d.customer?.email) return fail("Enter a phone number or email");
      let quote = null;
      try {
        const qpdf = await buildPacket({ ...d, signatures: {} }, { photos: await loadPhotos(body.photos), idPhoto: null });
        const key = `quotes/${Date.now()}-${safe(lastName(d))}.pdf`;
        await packets().set(key, qpdf, { metadata: { name: `Quote ${lastName(d)}.pdf` } });
        quote = { key, link: fileLink(req, key) };
      } catch { quote = null; }
      const g = await syncGhl(d, "lead", { quoteLink: quote?.link });
      const rec = g.contactId ? await saveForm(g.contactId, "lead", body.draft, { quoteLink: quote?.link || null }).catch(() => null) : null;
      return json({ ok: true, ghl: g, savedForm: !!rec, link: quote?.link || null });
    }
    if (path === "/deal" && req.method === "POST") return await handleDeal(req, body, false);
    if (path === "/saved") {
      const id = (url.searchParams.get("contactId") || "").trim();
      if (!id) return json({});
      return json((await saved().get(id, { type: "json" })) || {});
    }
    if (path === "/debug/opp") {
      const id = url.searchParams.get("id") || "";
      const o = await ghl.getOpp(id);
      return json({ id: o.id, name: o.name, pipelineId: o.pipelineId, stageId: o.pipelineStageId, jobPacketFieldId: await ghl.fieldId("Job Packet"), customFields: o.customFields });
    }
    if (path === "/attach" && req.method === "POST") {
      // Re-attach a saved packet to an opportunity (for jobs submitted before attachment worked)
      const e = await packets().getWithMetadata(String(body.packetKey || ""), { type: "arrayBuffer" });
      if (!e) return fail("Packet not found", 404);
      return json(await ghl.attachFile(String(body.oppId || ""), "Job Packet", e.metadata?.name || "packet.pdf", Buffer.from(e.data), "application/pdf"));
    }
    if (path === "/resend" && req.method === "POST") {
      const key = String(body.packetKey || "");
      const e = await packets().getWithMetadata(key, { type: "arrayBuffer" });
      if (!e) return fail("Packet not found", 404);
      const subject = String(body.subject || e.metadata?.name || "Job packet").replace(/\.pdf$/, "");
      try {
        await sendPacket({ subject, filename: e.metadata?.name || "packet.pdf", pdf: Buffer.from(e.data), text: `${subject}\n\nAttached: signed agreement, order sheet and staircase photos.\n\nCJ Dinsmore\nHomePro Mobility` });
      } catch (err) { return json({ ok: false, error: String(err.message || err).slice(0, 300) }); }
      if (body.oppId) await ghl.updateOpp(body.oppId, { fieldsByName: { "Packet Emailed": "Yes" } }).catch(() => {});
      // Customer copy that didn't go out the first time (usually the same email problem).
      let customerEmail = null;
      const c = await packets().getWithMetadata(key + ".customer.pdf", { type: "arrayBuffer" }).catch(() => null);
      if (c && c.metadata?.sent !== "yes") {
        try {
          const r = await sendCustomerCopy({ to: c.metadata.to, subject: c.metadata.subject, text: c.metadata.text, filename: c.metadata.name, pdf: Buffer.from(c.data) });
          await packets().set(key + ".customer.pdf", c.data, { metadata: { ...c.metadata, sent: "yes" } });
          customerEmail = { ok: true, to: c.metadata.to, redirected: r.redirected };
        } catch (err) { customerEmail = { ok: false, to: c.metadata.to, error: String(err.message || err).slice(0, 300) }; }
      }
      return json({ ok: true, subject, to: recipients(), customerEmail });
    }
    if (path === "/preview" && req.method === "POST") return await handleDeal(req, body, true);
    return fail("Not found", 404);
  } catch (e) {
    console.error(e);
    return fail(e.message || "Something went wrong", 500);
  }
};

export const config = { path: "/api/*" };

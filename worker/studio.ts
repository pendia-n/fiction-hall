import { stripeRequest } from "./stripe-payments";
import type { Env } from "./index";
const home = "https://jothable.online";
export async function authorEvent(c: any, e: any) {
  const obj = e.data.object;
  const id =
    e.type === "checkout.session.completed"
      ? obj.subscription
      : e.type.startsWith("customer.subscription.")
        ? obj.id
        : null;
  if (!id) return c.json({ ok: true });
  const sub = await stripeRequest(
    c.env,
    "subscriptions/" + encodeURIComponent(id),
  );
  const item = sub.items.data[0],
    price = item.price;
  if (
    sub.metadata.jothable_flow !== "author" ||
    price.currency !== "usd" ||
    !Number(sub.metadata.owner) ||
    price.unit_amount !==
      ({ month: 700, year: 4900 } as Record<string, number>)[
        price.recurring.interval
      ]
  )
    return c.json({ error: "Invalid product" }, 400);
  const expires = ["active", "trialing"].includes(sub.status)
    ? (item.current_period_end || sub.current_period_end) * 1000
    : 0;
  await c.env.DB.prepare(
    "INSERT INTO author_plans VALUES(?,?,?,?,?) ON CONFLICT(sub) DO UPDATE SET until_ms=excluded.until_ms,stamp=excluded.stamp WHERE excluded.stamp>=author_plans.stamp",
  )
    .bind(id, Number(sub.metadata.owner), sub.customer, expires, e.created)
    .run();
  return c.json({ ok: true });
}
export async function reviewCopy(c: any) {
  const { id, para, body } = await c.req.json();
  const db: D1Database = c.env.DB;
  const v = await db
    .prepare(
      "SELECT v.id,v.title,v.body FROM author_versions v JOIN author_invites i ON v.id=i.version WHERE i.id=? AND expires>?",
    )
    .bind(String(id), Date.now())
    .first<{ id: string; title: string; body: string }>();
  if (!v) return c.json({ error: "Review expired" }, 404);
  if (
    typeof body === "string" &&
    body.trim() &&
    body.length <= 2000 &&
    Number.isInteger(para) &&
    para >= 0 &&
    para < v.body.split(/\n+/).length
  )
    await db
      .prepare("INSERT INTO author_feedback VALUES(?,?,?,?,?)")
      .bind(crypto.randomUUID(), v.id, para, body, Date.now())
      .run();
  c.header("Cache-Control", "no-store");
  return c.json({ title: v.title, text: v.body });
}
export async function studio(c: any) {
  const e: Env = c.env,
    db = e.DB,
    uid = Number(c.get("userId")),
    b = await c.req.json(),
    a = b.action,
    now = Date.now();
  const q = (sql: string, ...args: any[]) => db.prepare(sql).bind(...args);
  const deny = (error = "Access denied") => c.json({ error }, 403);
  c.header("Cache-Control", "no-store");
  const plan = await q(
    "SELECT customer FROM author_plans WHERE owner=? AND until_ms>? ORDER BY until_ms DESC LIMIT 1",
    uid,
    now,
  ).first<{ customer: string }>();
  const pro = !!plan;
  if (a === "newCollection") {
    const title = String(b.title || "")
      .trim()
      .slice(0, 160);
    if (!title) return deny("Title required");
    const result = await db.batch([
      q(
        "INSERT INTO story(title,user_id,rental_price,perm_price) VALUES(?,?,5,8)",
        title,
        uid,
      ),
      q(
        "INSERT INTO author_private SELECT id FROM story WHERE title=? AND user_id=?",
        title,
        uid,
      ),
    ]);
    return c.json({ id: result[0].meta.last_row_id });
  }
  if (a === "billing") {
    if (plan)
      return c.json(
        await stripeRequest(e, "billing_portal/sessions", {
          customer: plan.customer,
          return_url: home + "/neu",
        }).then((s) => ({ url: s.url })),
      );
    if (
      !["year", "month"].includes(b.term) ||
      !e.STRIPE_CHECKOUT_WEBHOOK_SECRET
    )
      return deny("Billing unavailable");
    const session = await stripeRequest(e, "checkout/sessions", {
      mode: "subscription",
      success_url: home + "/neu",
      cancel_url: home + "/neu",
      "metadata[jothable_flow]": "author",
      "subscription_data[metadata][jothable_flow]": "author",
      "subscription_data[metadata][owner]": String(uid),
      "line_items[0][price_data][currency]": "usd",
      "line_items[0][price_data][unit_amount]":
        b.term === "month" ? "700" : "4900",
      "line_items[0][price_data][recurring][interval]": b.term,
      "line_items[0][price_data][product_data][name]": "Jothable Author Pro",
      "line_items[0][quantity]": "1",
    });
    return c.json({ url: session.url });
  }
  const neu = await e.NEU.prepare("SELECT id FROM users WHERE password_salt=?")
    .bind("j:" + uid)
    .first<string>("id");
  if(a==="load" && b.fromNeu && b.board && (!neu || !await e.NEU.prepare("SELECT 1 FROM boards WHERE id=? AND owner_id=?").bind(b.board,neu).first()))
    return c.json({accountMismatch:true});
  if (a === "connect" && neu)
    await q("INSERT OR REPLACE INTO author_neu VALUES(?,?)", uid, neu).run();
  if (a === "disconnect")
    await db.batch([
      q("DELETE FROM author_neu WHERE owner=?", uid),
      q("DELETE FROM author_refs WHERE owner=?", uid),
    ]);
  const linked =
    !!neu &&
    !!(await q(
      "SELECT 1 FROM author_neu WHERE owner=? AND neu=?",
      uid,
      neu,
    ).first());
  const paid =
    linked &&
    !!(await e.NEU.prepare(
      "SELECT 1 FROM subscriptions WHERE user_id=? AND status IN ('active','trialing','canceled') AND period_end>?",
    )
      .bind(neu, now / 1000)
      .first());
  const story = Number(b.story) || 0,
    note = Number(b.note) || 0;
  if (
    story &&
    !(await q(
      "SELECT 1 FROM story WHERE id=? AND user_id=?",
      story,
      uid,
    ).first())
  )
    return deny();
  const current = note
    ? await q(
        "SELECT id,title,text,live FROM writing WHERE id=? AND story_id=?",
        note,
        story,
      ).first<any>()
    : null;
  if (note && (!story || !current)) return deny();
  if (["load", "connect", "disconnect"].includes(a)) {
    const stories = (
      await q("SELECT id,title FROM story WHERE user_id=?", uid).all()
    ).results;
    const notes = story
      ? (
          await q(
            "SELECT id,title,live FROM writing WHERE story_id=? ORDER BY id",
            story,
          ).all()
        ).results
      : [];
    const boards = linked
      ? (
          await e.NEU.prepare("SELECT id,name FROM boards WHERE owner_id=?")
            .bind(neu)
            .all()
        ).results
      : [];
    const refs = linked
      ? (
          await q(
            "SELECT board,ids,note FROM author_refs WHERE owner=? AND story=? AND note IN (0,?)",
            uid,
            story,
            note,
          ).all()
        ).results
      : [];
    const versions =
      pro && note
        ? (
            await q(
              "SELECT id,label,stamp FROM author_versions WHERE owner=? AND note=? ORDER BY stamp DESC LIMIT 100",
              uid,
              note,
            ).all()
          ).results
        : [];
    const feedback =
      pro && note
        ? (
            await q(
              "SELECT v.label,f.para,f.body,v.id FROM author_feedback f JOIN author_versions v ON v.id=f.version WHERE v.owner=? AND v.note=? ORDER BY f.stamp DESC",
              uid,
              note,
            ).all()
          ).results
        : [];
    const stats =
      pro && note
        ? await q(
            "SELECT (SELECT COUNT(*) FROM writing_view WHERE writing_id=?) views,COALESCE(sum(starts),0) starts,COALESCE(sum(ends),0) ends FROM author_reads WHERE note=?",
            note,
            note,
          ).first()
        : null;
    return c.json({
      pro,
      paid,
      linked,
      stories,
      notes,
      boards,
      destinations: linked
        ? (
            await q(
              "SELECT a.board,a.story,a.note,s.title AS collection,w.title AS chapter FROM author_refs a JOIN story s ON s.id=a.story AND s.user_id=a.owner LEFT JOIN writing w ON w.id=a.note AND w.story_id=s.id WHERE a.owner=? AND (a.note=0 OR w.id IS NOT NULL)",
              uid,
            ).all()
          ).results
        : [],
      refs,
      versions,
      feedback,
      stats,
    });
  }
  if (a === "export" && pro && story) {
    return c.json({
      imageIds: (
        await q("SELECT id FROM collection_image WHERE story_id=?", story).all()
      ).results.map((r: any) => String(r.id)),
      chapters: (
        await q(
          "SELECT id,title,text FROM writing WHERE story_id=? AND (?=0 OR id=?) ORDER BY id",
          story,
          note,
          note,
        ).all()
      ).results,
    });
  }
  if (a === "snapshot" && pro && current) {
    const id = crypto.randomUUID();
    await q(
      "INSERT INTO author_versions VALUES(?,?,?,?,?,?,?)",
      id,
      uid,
      note,
      String(b.heading || current.title).slice(0, 200),
      typeof b.draft === "string" && !current.live
        ? b.draft
        : current.text || "",
      String(b.label || "Snapshot").slice(0, 100),
      now,
    ).run();
    return c.json({ id });
  }
  if (pro && current && b.version) {
    const version = await q(
      "SELECT title,body FROM author_versions WHERE id=? AND owner=? AND note=?",
      b.version,
      uid,
      note,
    ).first();
    if (!version) return deny();
    if (a === "restore") return c.json(version);
    if (a === "invite") {
      const id = crypto.randomUUID();
      await q(
        "INSERT INTO author_invites VALUES(?,?,?)",
        id,
        b.version,
        now + 604800000,
      ).run();
      return c.json({ url: home + "/review#" + id });
    }
    if (a === "revoke") {
      await q("DELETE FROM author_invites WHERE version=?", b.version).run();
      return c.json({ ok: true });
    }
  }
  if (
    !linked ||
    !b.board ||
    !(await e.NEU.prepare("SELECT 1 FROM boards WHERE id=? AND owner_id=?")
      .bind(b.board, neu)
      .first())
  )
    return deny();
  const rows = (
    await e.NEU.prepare(
      "SELECT id,text,x,y,image_key IS NOT NULL AS image FROM seeds WHERE board_id=?",
    )
      .bind(b.board)
      .all<any>()
  ).results;
  if (a === "seeds") {
    const info = await e.NEU.prepare(
      "SELECT body FROM garden_details WHERE board=?",
    )
      .bind(b.board)
      .first<string>("body");
    return c.json({
      rows,
      annotations: JSON.parse(info || "{}").annotations || {},
    });
  }
  if (a === "image") {
    const key = await e.NEU.prepare(
      "SELECT image_key FROM seeds WHERE board_id=? AND id=?",
    )
      .bind(b.board, b.seed)
      .first<string>("image_key");
    if (!key?.startsWith(neu + "/")) return deny();
    const image = await e.NEU_MEDIA.get(key);
    if (!image) return deny("Missing image");
    return new Response(image.body, {
      headers: {
        "Content-Type":
          image.httpMetadata?.contentType || "application/octet-stream",
        "Cache-Control": "private,no-store",
      },
    });
  }
  if (!story) return deny();
  const ids: string[] = Array.isArray(b.ids)
    ? b.ids.filter((id: string) => rows.some((s) => s.id === id))
    : [];
  if (a === "attach" && (pro || paid)) {
    await q(
      "INSERT OR REPLACE INTO author_refs VALUES(?,?,?,?,?)",
      uid,
      story,
      note,
      b.board,
      JSON.stringify(ids),
    ).run();
    return c.json({ ok: true });
  }
  if (a === "detach") {
    await q(
      "DELETE FROM author_refs WHERE owner=? AND story=? AND note=? AND board=?",
      uid,
      story,
      note,
      b.board,
    ).run();
    return c.json({ ok: true });
  }
  return deny("Choose a paid plan to keep live links.");
}

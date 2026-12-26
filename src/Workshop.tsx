import { useEffect, useState } from "react";
import {useAuth} from "./context/AuthContext";
import { manuscript } from "./authorExport";
import "./workshop.css";
async function send(payload: unknown, url = "/api/studio") {
  const r = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!r.ok)
    throw Error(
      r.status === 401
        ? "Sign in to open your private writing desk. Your Neu selection will follow you."
        : (await r.json()).error || "Request failed",
    );
  return r.json();
}
export function Reviewer() {
  const id = location.hash.slice(1),
    [v, set] = useState<any>(),
    [message, msg] = useState("");
  useEffect(() => {
    send({ id }, "/api/review-copy")
      .then(set)
      .catch((e) => msg(String(e)));
  }, [id]);
  return (
    <main className="editorial-page">
      <h2>{v?.title}</h2>
      <p role="status">{message}</p>
      {v?.text.split(/\n+/).map((p: string, i: number) => (
        <div key={i}>
          <p>{p}</p>
          <button
            className="btn btn-outline"
            onClick={async () => {
              const body = prompt("Comment on paragraph " + (i + 1));
              if (!body) return;
              try {
                await send({ id, para: i, body }, "/api/review-copy");
                msg("Comment sent");
              } catch (e) {
                msg(String(e));
              }
            }}
          >
            Comment · ¶ {i + 1}
          </button>
        </div>
      ))}
    </main>
  );
}
type Seed = { id: string; text: string; x: number; y: number; image: boolean };
type Item = { id: number; title: string; live: number };
type Props = {
  storyId?: string;
  noteId?: string;
  draft?: string;
  heading?: string;
  insert?: (text: string, title?: string) => void;
  upload?: (file: File) => Promise<void>;
};
export function Workshop({
  storyId,
  noteId,
  draft = "",
  heading,
  insert,
  upload,
}: Props) {
  const {loading,user,logout,refreshUser}=useAuth();
  const [retry,again]=useState(0);
  const [pending,setPending]=useState(true);
  const [story, setStory] = useState(storyId || ""),
    [note, setNote] = useState(noteId || ""),
    [info, set] = useState<any>(),
    [message, msg] = useState(""),
    [board, pick] = useState(
      new URLSearchParams(location.search).get("board") || "",
    ),
    [data, setData] = useState<any>(),
    [ids, select] = useState<string[]>(
      location.hash.slice(1).split(",").filter(Boolean),
    ),
    [search, find] = useState(""),
    [open, show] = useState(!storyId),
    [scope, setScope] = useState<string[]>([]),
    [busy, wait] = useState(false);
  const call = (action: string, extra = {}) =>
    send({ action, story, note, board, ids, ...extra });
  function load() {
    return call("load").then(set);
  }
  const run = async (task: () => Promise<void>) => {
    if (busy) return;
    wait(true);
    msg("");
    try {
      await task();
    } catch (e) {
      msg(String(e));
    } finally {
      wait(false);
    }
  };
  useEffect(() => {
    let active = true;
    if(loading || !user)return;
    setPending(true);
    msg("");
    call("load",{fromNeu:!storyId})
      .then((v) => {
        if (active) {
          set(v);
          if (!board && v.refs.length) {
            pick(v.refs[0].board);
            setScope(JSON.parse(v.refs[0].ids));
          }
        }
      })
      .catch((e) => {if(active){msg(String(e));void refreshUser()}})
      .finally(()=>{if(active)setPending(false)});
    return () => {
      active = false;
    };
  }, [story, note,loading,user?.id,retry]);
  useEffect(() => {
    let active = true;
    setData(undefined);
    if (info?.linked && board)
      call("seeds")
        .then((x) => {
          if (active) setData(x);
        })
        .catch((e) => msg(String(e)));
    return () => {
      active = false;
    };
  }, [board, info?.linked]);
  const command = draft.match(/(?:^|\n)\/neu(?: ([^\n]*))?$/);
  useEffect(() => {
    if (command) {
      show(true);
      find(command[1] || "");
    }
  }, [command?.[0]]);
  const rows: Seed[] = (data?.rows || []).filter(
    (s: Seed) => !scope.length || scope.includes(s.id),
  );
  const matches = rows.filter((s) =>
    s.text.toLowerCase().includes(search.toLowerCase()),
  );
  const words = new Set(
    draft
      .slice(-180)
      .toLowerCase()
      .match(/[\p{L}]{5,}/gu) || [],
  );
  const suggested =
    info?.pro && info.refs.some((r: any) => r.board === board)
      ? rows.filter((s) =>
          s.text
            .toLowerCase()
            .split(/[^\p{L}]+/u)
            .some((w) => words.has(w)),
        )
      : [];
  const chosen = ids.length
    ? ids.flatMap((id) => rows.filter((s) => s.id === id))
    : rows;
  const body = chosen.map((s) => s.text).join("\n\n"),
    outline = chosen.map((s, i) => i + 1 + ". " + s.text).join("\n");
  const bibliography = chosen
    .map((s) => data?.annotations?.[s.id])
    .filter(Boolean)
    .filter((v, i, items) => items.indexOf(v) === i)
    .map((v, i) => `[${i + 1}] ${v}`)
    .join("\n\n");
  const base = draft.replace(/(?:^|\n)\/neu(?: [^\n]*)?$/, "");
  async function create(contents: string) {
    let sid = story;
    if (!sid) {
      const title = prompt(
        "Private collection title. The collection becomes visible when a chapter is published.",
      );
      if (!title) return;
      sid = (await call("newCollection", { title })).id;
    }
    const title = prompt("Private chapter title");
    if (!title) return;
    const result = await send(
      { title, text: contents, storyId: Number(sid) },
      "/api/notes",
    );
    location.assign(
      "/fiction/collections/" + sid + "/notes/" + result.id + "/write",
    );
  }
  const range = (key: "x" | "y") => {
    const values = rows.map((s) => s[key]),
      lo = Math.min(...values),
      size = Math.max(1, Math.max(...values) - lo);
    return (s: Seed) => 12 + ((s[key] - lo) / size) * 76;
  };
  const px = range("x"),
    py = range("y");
  const title =
    heading ||
    info?.stories.find((s: Item) => s.id === Number(story))?.title ||
    "Manuscript";
  return (
    <aside className={"workshop " + (storyId ? "side" : "standalone")}>
      <button className="btn btn-outline" onClick={() => show(!open)}>
        {open ? "Close tools" : "Neu & author tools"}{" "}
        {suggested.length ? " · " + suggested.length + " related" : ""}
      </button>
      {open && (
        <>
          <h2>Writing desk</h2>
          <p role="status">{message.replace(/^Error: Sign in/, "Sign in")}</p>
          {loading ? <p>Checking your Jothable session…</p> : !user ? (
            <a
              href={
                storyId
                  ? "/auth"
                  : "/auth?desk=1" +
                    (board ? "&board=" + encodeURIComponent(board) : "") +
                    location.hash
              }
            >
              Sign in to Jothable
            </a>
          ) : pending ? <p>Opening the writing desk for {user.username}…</p>
          : info?.accountMismatch ? <><p>This board is unavailable to {user.username}. Check the board or switch accounts.</p><button className="btn btn-outline" onClick={async()=>{if(await logout()) location.assign("/auth?desk=1&board="+encodeURIComponent(board)+location.hash)}}>Switch account</button></>
          : !info ? (<button className="btn btn-outline" onClick={()=>again(retry+1)}>Retry opening desk</button>
          ) : (
            <>
              {!storyId && (
                <>
                  <select
                    aria-label="Collection"
                    value={story}
                    onChange={(e) => {
                      setStory(e.target.value);
                      setNote("");
                    }}
                  >
                    <option value="">New collection</option>
                    {info.stories.map((s: Item) => (
                      <option key={s.id} value={s.id}>
                        {s.title}
                      </option>
                    ))}
                  </select>
                  {story && (
                    <select
                      aria-label="Chapter"
                      value={note}
                      onChange={(e) => setNote(e.target.value)}
                    >
                      <option value="">Whole collection</option>
                      {info.notes.map((s: Item) => (
                        <option key={s.id} value={s.id}>
                          {s.title}
                        </option>
                      ))}
                    </select>
                  )}
                  {note && (
                    <a
                      href={
                        "/fiction/collections/" +
                        story +
                        "/notes/" +
                        note +
                        "/write"
                      }
                    >
                      Open editor ↗
                    </a>
                  )}
                </>
              )}
              <details open>
                <summary>Neu references · {user.username}</summary>
                {!info.linked ? (
                  <button
                    onClick={() =>
                      run(async () => {
                        if (
                          confirm(
                            "Allow Jothable to read your linked Neu gardens until you disconnect?",
                          )
                        ) {
                          const v = await call("connect");
                          set(v);
                          if (!v.linked)
                            msg("A linked Neu account is required.");
                        }
                      })
                    }
                  >
                    Connect my Neu gardens
                  </button>
                ) : (
                  <>
                    <select
                      aria-label="Garden"
                      value={board}
                      onChange={(e) => {
                        pick(e.target.value);
                        select([]);
                        setScope([]);
                      }}
                    >
                      <option value="">All my gardens</option>
                      {info.boards.map((g: any) => (
                        <option key={g.id} value={g.id}>
                          {g.name}
                        </option>
                      ))}
                    </select>
                    {!storyId &&
                      board &&
                      info.destinations
                        ?.filter((d: any) => d.board === board)
                        .map((d: any) => (
                          <p key={d.story + "-" + d.note}>
                            {d.note ? (
                              <a
                                href={`/fiction/collections/${d.story}/notes/${d.note}/write`}
                              >
                                Open linked chapter · {d.collection} /{" "}
                                {d.chapter}
                              </a>
                            ) : (
                              <button
                                onClick={() => {
                                  setStory(String(d.story));
                                  setNote("");
                                }}
                              >
                                Linked collection · {d.collection}
                              </button>
                            )}
                          </p>
                        ))}
                    {info.refs.map((r: any) => (
                      <div key={r.board + r.note}>
                        <button
                          onClick={() => {
                            pick(r.board);
                            setScope(JSON.parse(r.ids));
                            select([]);
                          }}
                        >
                          {r.note ? "Chapter" : "Collection"} ·{" "}
                          {info.boards.find((g: any) => g.id === r.board)?.name}
                        </button>
                        <button
                          onClick={() =>
                            run(async () => {
                              await call("detach", {
                                board: r.board,
                                note: r.note,
                              });
                              await load();
                            })
                          }
                        >
                          Detach
                        </button>
                      </div>
                    ))}
                    {data && (
                      <>
                        <input
                          placeholder="Search seeds or type /neu in draft"
                          value={search}
                          onChange={(e) => find(e.target.value)}
                        />
                        <div className="seedplot">
                          <svg width="100%" height="100%">
                            {rows
                              .slice(0, 100)
                              .flatMap((s, i) =>
                                rows
                                  .slice(i + 1, 100)
                                  .map((t) =>
                                    Math.hypot(s.x - t.x, s.y - t.y) < 400 ? (
                                      <line
                                        key={s.id + t.id}
                                        stroke="#85a58b"
                                        x1={px(s) + "%"}
                                        x2={px(t) + "%"}
                                        y1={py(s) + "%"}
                                        y2={py(t) + "%"}
                                      />
                                    ) : null,
                                  ),
                              )}
                          </svg>
                          {rows.slice(0, 100).map((s, i) => (
                            <button
                              key={s.id}
                              aria-label={s.text}
                              aria-pressed={ids.includes(s.id)}
                              style={{ left: px(s) + "%", top: py(s) + "%" }}
                              onClick={() =>
                                select(
                                  ids.includes(s.id)
                                    ? ids.filter((id) => id !== s.id)
                                    : [...ids, s.id],
                                )
                              }
                            >
                              {i + 1}
                            </button>
                          ))}
                        </div>
                        <button onClick={() => select([])}>
                          Clear · {ids.length || "all"} selected
                        </button>
                        <div className="seedlist">
                          {matches.map((s) => (
                            <div key={s.id}>
                              <button
                                aria-pressed={ids.includes(s.id)}
                                onClick={() =>
                                  select(
                                    ids.includes(s.id)
                                      ? ids.filter((id) => id !== s.id)
                                      : [...ids, s.id],
                                  )
                                }
                              >
                                {suggested.includes(s) ? "✳ " : ""}
                                {ids.includes(s.id)
                                  ? "✓ " + (ids.indexOf(s.id) + 1)
                                  : rows.indexOf(s) + 1}{" "}
                                · {s.text}
                              </button>
                              <a
                                href={
                                  "https://neu.jothable.online/boards/" +
                                  board +
                                  "?seed=" +
                                  s.id
                                }
                                target="_blank"
                                rel="noreferrer"
                              >
                                Source ↗
                              </a>
                              {s.image && upload && (
                                <button
                                  onClick={() =>
                                    run(async () => {
                                      const res = await fetch("/api/studio", {
                                        method: "POST",
                                        headers: {
                                          "Content-Type": "application/json",
                                        },
                                        body: JSON.stringify({
                                          action: "image",
                                          board,
                                          seed: s.id,
                                        }),
                                      });
                                      if (!res.ok)
                                        throw Error("Image unavailable");
                                      const img = await createImageBitmap(
                                          await res.blob(),
                                        ),
                                        cv = document.createElement("canvas");
                                      let scale = Math.min(
                                        1,
                                        1000 / Math.max(img.width, img.height),
                                      );
                                      for (let i = 0; i < 6; i++) {
                                        cv.width = Math.max(
                                          1,
                                          Math.round(img.width * scale),
                                        );
                                        cv.height = Math.max(
                                          1,
                                          Math.round(img.height * scale),
                                        );
                                        cv.getContext("2d")!.drawImage(
                                          img,
                                          0,
                                          0,
                                          cv.width,
                                          cv.height,
                                        );
                                        const blob =
                                          await new Promise<Blob | null>(
                                            (resolve) => cv.toBlob(resolve),
                                          );
                                        if (blob && blob.size <= 900 * 1024) {
                                          await upload(
                                            new File([blob], "seed.png", {
                                              type: "image/png",
                                            }),
                                          );
                                          return;
                                        }
                                        scale *= 0.7;
                                      }
                                      throw Error("Image too large");
                                    })
                                  }
                                >
                                  Copy to chapter images
                                </button>
                              )}
                            </div>
                          ))}
                        </div>
                        {story && (info.paid || info.pro) && (
                          <button
                            onClick={() =>
                              run(async () => {
                                await call("attach");
                                await load();
                                msg("Linked privately");
                              })
                            }
                          >
                            Attach to {note ? "chapter" : "collection"}
                          </button>
                        )}
                        {insert && (
                          <>
                            <button
                              onClick={() => insert(base + "\n\n" + body)}
                            >
                              Insert text
                            </button>
                            <button
                              onClick={() => insert(base + "\n\n" + outline)}
                            >
                              Insert outline
                            </button>
                            {info.pro && bibliography && (
                              <button
                                onClick={() =>
                                  insert(
                                    base +
                                      "\n\n## References\n\n" +
                                      bibliography,
                                  )
                                }
                              >
                                Insert reference notes
                              </button>
                            )}
                          </>
                        )}
                        <button
                          disabled={!chosen.length}
                          onClick={() => run(() => create(outline))}
                        >
                          Create private chapter from outline
                        </button>
                      </>
                    )}
                    <button
                      onClick={() =>
                        run(async () => {
                          if (
                            confirm(
                              "Disconnect Neu and clear all private attachments?",
                            )
                          ) {
                            set(await call("disconnect"));
                            pick("");
                            select([]);
                          }
                        })
                      }
                    >
                      Disconnect
                    </button>
                  </>
                )}
              </details>
              <details open={!info.pro}>
                <summary>Author Pro</summary>
                {!info.pro ? (
                  <>
                    <p>
                      Keep named drafts, invite reviewers and export your own
                      work. Writing and publishing remain free.
                    </p>
                    {["month", "year"].map((term) => (
                      <button
                        key={term}
                        disabled={busy}
                        onClick={() =>
                          run(async () => {
                            if (
                              confirm(
                                "Start a recurring " +
                                  term +
                                  "ly subscription through Stripe?",
                              )
                            )
                              location.assign(
                                (await call("billing", { term })).url,
                              );
                          })
                        }
                      >
                        {term === "month" ? "$7 monthly" : "$49 annually"}
                      </button>
                    ))}
                  </>
                ) : (
                  <>
                    <button
                      onClick={() =>
                        run(async () =>
                          location.assign((await call("billing")).url),
                        )
                      }
                    >
                      Manage subscription
                    </button>
                    {story && (
                      <>
                        <p>
                          Export saved {note ? "chapter" : "collection"}. EPUB
                          and Word include this collection’s inserted PNGs.
                          Markdown keeps image links.
                        </p>
                        {["epub", "docx", "md"].map((format) => (
                          <button
                            key={format}
                            onClick={() =>
                              run(async () => {
                                const data = await call("export");
                                await manuscript(
                                  title,
                                  data.chapters,
                                  format,
                                  data.imageIds,
                                );
                              })
                            }
                          >
                            {format.toUpperCase()}
                          </button>
                        ))}
                      </>
                    )}
                    {note && (
                      <>
                        <p>
                          {info.stats?.views} views · {info.stats?.starts} opens
                          · {info.stats?.ends} reached the end
                        </p>
                        <button
                          onClick={() =>
                            run(async () => {
                              const label = prompt("Name the saved draft");
                              if (label) {
                                await call("snapshot", {
                                  label,
                                  heading,
                                  draft: storyId ? draft : undefined,
                                });
                                await load();
                              }
                            })
                          }
                        >
                          Save version
                        </button>
                        {info.versions.map((v: any) => (
                          <div key={v.id}>
                            <b>{v.label}</b>{" "}
                            {new Date(v.stamp).toLocaleString()}
                            {insert && (
                              <button
                                onClick={() =>
                                  run(async () => {
                                    if (
                                      confirm(
                                        "Replace editor contents and save a backup?",
                                      )
                                    ) {
                                      await call("snapshot", {
                                        label: "Before restore",
                                        heading,
                                        draft,
                                      });
                                      const old = await call("restore", {
                                        version: v.id,
                                      });
                                      insert(old.body, old.title);
                                      await load();
                                    }
                                  })
                                }
                              >
                                Restore
                              </button>
                            )}
                            <button
                              onClick={() =>
                                run(async () => {
                                  const old = await call("restore", {
                                    version: v.id,
                                  });
                                  await create(old.body);
                                })
                              }
                            >
                              Branch to private chapter
                            </button>
                            <button
                              onClick={() =>
                                run(async () => {
                                  if (
                                    confirm(
                                      "Anyone with this seven-day link can read and comment on this text snapshot.",
                                    )
                                  )
                                    msg(
                                      (await call("invite", { version: v.id }))
                                        .url,
                                    );
                                })
                              }
                            >
                              Invite
                            </button>
                            <button
                              onClick={() =>
                                run(async () => {
                                  await call("revoke", { version: v.id });
                                  msg("Links revoked");
                                })
                              }
                            >
                              Revoke
                            </button>
                          </div>
                        ))}
                        {info.feedback.map((f: any, i: number) => (
                          <p key={i}>
                            {f.label} ¶{f.para + 1} · {f.body}
                          </p>
                        ))}
                      </>
                    )}
                  </>
                )}
              </details>
            </>
          )}
        </>
      )}
    </aside>
  );
}

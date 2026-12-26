import { zipSync, strToU8 } from "fflate";
const xml = (s: string) =>
  s
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
export async function manuscript(
  title: string,
  chapters: { title: string; text: string }[],
  format: string,
  imageIds: string[] = [],
) {
  if (!chapters.length) throw Error("No chapters");
  const files: Record<string, Uint8Array> = {};
  // EPUB readers require the uncompressed mimetype entry before any media.
  if (format === "epub") files.mimetype = strToU8("application/epub+zip");
  const add = (name: string, body: string) =>
    (files[name] = strToU8('<?xml version="1.0" encoding="UTF-8"?>' + body));
  const md = chapters.map((c) => "# " + c.title + "\n\n" + c.text).join("\n\n");
  const imagePattern = /!\[([^\]\n]*)\]\(\/api\/images\/([\w-]+)\)/g;
  const images = new Map<string, { name: string; w: number; h: number }>();
  if (format !== "md")
    for (const [, , id] of md.matchAll(imagePattern)) {
      if (images.has(id)) continue;
      if (!imageIds.includes(id))
        throw Error(
          "A referenced PNG is missing or belongs to another collection. Check the image links before exporting.",
        );
      const r = await fetch("/api/images/" + id, {
        redirect: "error",
        cache: "no-store",
      });
      if (!r.ok || r.headers.get("content-type") !== "image/png")
        throw Error("Cannot load an illustration. Retry the export.");
      const bytes = new Uint8Array(await r.arrayBuffer());
      if (
        bytes.length < 24 ||
        bytes[0] !== 137 ||
        bytes[1] !== 80 ||
        bytes[2] !== 78 ||
        bytes[3] !== 71
      )
        throw Error("Invalid PNG");
      const v = new DataView(bytes.buffer),
        w = v.getUint32(16),
        h = v.getUint32(20);
      if (!w || !h) throw Error("Invalid image dimensions");
      const scale = Math.min(9525, 5100000 / w, 7200000 / h),
        name = "art" + images.size;
      images.set(id, {
        name,
        w: Math.round(w * scale),
        h: Math.round(h * scale),
      });
      files[(format === "epub" ? "" : "word/") + "media/" + name + ".png"] =
        bytes;
    }
  let drawing = 0;
  function line(text: string, word: boolean) {
    const escape = (s: string) =>
      word
        ? '<w:r><w:t xml:space="preserve">' + xml(s) + "</w:t></w:r>"
        : xml(s);
    let pos = 0,
      out = "";
    for (const m of text.matchAll(imagePattern)) {
      out += escape(text.slice(pos, m.index));
      const { name, w, h } = images.get(m[2])!,
        alt = xml(m[1]).replaceAll('"', "&quot;");
      const size = 'cx="' + w + '" cy="' + h + '"';
      out += word
        ? `<w:r><w:drawing><wp:inline><wp:extent ${size}/><wp:docPr id="${++drawing}" name="${name}" descr="${alt}"/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="${drawing}" name="${name}.png"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="${name}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext ${size}/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`
        : `<img alt="${alt}" src="media/${name}.png" style="max-width:100%;height:auto"/>`;
      pos = m.index + m[0].length;
    }
    return out + escape(text.slice(pos));
  }
  if (format === "epub") {
    add(
      "META-INF/container.xml",
      '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="package.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
    );
    const page = (name: string, s: string) =>
      '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>' +
      xml(name) +
      "</title></head><body><h1>" +
      xml(name) +
      "</h1>" +
      s +
      "</body></html>";
    let manifest = "",
      spine = "",
      nav = "";
    for (const { name } of images.values())
      manifest +=
        '<item id="' +
        name +
        '" href="media/' +
        name +
        '.png" media-type="image/png"/>';
    chapters.forEach((c, i) => {
      const path = "part" + i + ".xhtml";
      manifest +=
        '<item id="c' +
        i +
        '" href="' +
        path +
        '" media-type="application/xhtml+xml"/>';
      spine += '<itemref idref="c' + i + '"/>';
      nav += '<li><a href="' + path + '">' + xml(c.title) + "</a></li>";
      add(
        path,
        page(
          c.title,
          c.text
            .split(/\n+/)
            .map((t) => "<p>" + line(t, false) + "</p>")
            .join(""),
        ),
      );
    });
    add(
      "nav.xhtml",
      page(title, '<nav epub:type="toc"><ol>' + nav + "</ol></nav>"),
    );
    add(
      "package.opf",
      '<package version="3.0" xmlns="http://www.idpf.org/2007/opf" unique-identifier="book"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="book">urn:uuid:' +
        crypto.randomUUID() +
        "</dc:identifier><dc:title>" +
        xml(title) +
        '</dc:title><dc:language>und</dc:language><meta property="dcterms:modified">' +
        new Date().toISOString().slice(0, 19) +
        'Z</meta></metadata><manifest><item id="nav" properties="nav" href="nav.xhtml" media-type="application/xhtml+xml"/>' +
        manifest +
        "</manifest><spine>" +
        spine +
        "</spine></package>",
    );
  } else if (format === "docx") {
    add(
      "[Content_Types].xml",
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="png" ContentType="image/png"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    );
    add(
      "_rels/.rels",
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    );
    if (images.size)
      add(
        "word/_rels/document.xml.rels",
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
          Array.from(
            images.values(),
            ({ name }) =>
              '<Relationship Id="' +
              name +
              '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/' +
              name +
              '.png"/>',
          ).join("") +
          "</Relationships>",
      );
    add(
      "word/document.xml",
      '<w:document xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
        md
          .split("\n")
          .map((l) =>
            l.includes("](/api/images/")
              ? "<w:p>" + line(l, true) + "</w:p>"
              : "<w:p><w:r>" +
                (l.startsWith("# ")
                  ? '<w:rPr><w:b/><w:sz w:val="36"/></w:rPr>'
                  : "") +
                '<w:t xml:space="preserve">' +
                xml(l.replace(/^# /, "")) +
                "</w:t></w:r></w:p>",
          )
          .join("") +
        "</w:body></w:document>",
    );
  }
  const url = URL.createObjectURL(
    new Blob([
      format === "md" ? md : new Uint8Array(zipSync(files, { level: 0 })),
    ]),
  );
  const link = document.createElement("a");
  link.download = title + "." + format;
  link.href = url;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

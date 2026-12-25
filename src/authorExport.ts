import { zipSync, strToU8 } from "fflate";
const xml = (s: string) =>
  s
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
export function manuscript(
  title: string,
  chapters: { title: string; text: string }[],
  format: string,
) {
  if (!chapters.length) throw Error("No chapters");
  const files: Record<string, Uint8Array> = {};
  const add = (name: string, body: string) =>
    (files[name] = strToU8('<?xml version="1.0" encoding="UTF-8"?>' + body));
  const md = chapters.map((c) => "# " + c.title + "\n\n" + c.text).join("\n\n");
  if (format === "epub") {
    files.mimetype = strToU8("application/epub+zip");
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
            .map((t) => "<p>" + xml(t) + "</p>")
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
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    );
    add(
      "_rels/.rels",
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    );
    add(
      "word/document.xml",
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
        md
          .split("\n")
          .map(
            (l) =>
              "<w:p><w:r>" +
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

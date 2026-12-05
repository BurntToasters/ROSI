export function parseFfmpegNoticeSummary(notice) {
  const text = String(notice ?? "");
  const heading = /^Statically linked components\r?\n-+\r?\n/m.exec(text);
  const end = /^Copyright and permission notices\b.*\r?\n[= -]+\r?\n/m.exec(
    text,
  );
  if (!heading || !end || end.index <= heading.index) {
    throw new Error(
      "FFmpeg NOTICE.txt has no complete Statically linked components section.",
    );
  }
  const section = text.slice(heading.index + heading[0].length, end.index);
  const notLinkedMatch = section.match(
    /Built in the builder but not linked into these binaries:\s*([\s\S]*?)\.\s*Build-time tools/m,
  );
  if (!notLinkedMatch) {
    throw new Error(
      "FFmpeg NOTICE.txt has no Built in the builder but not linked section.",
    );
  }
  const linkedTable = section.slice(0, notLinkedMatch.index);
  const linked = [];
  for (const line of linkedTable.split(/\r?\n/u)) {
    const row = line.match(/^ {2}(.+?)\s{2,}\S/u);
    if (!row) continue;
    const name = row[1].trim();
    if (
      name &&
      name !== "Component" &&
      !/^[-]+$/u.test(name) &&
      !linked.some((component) => component.name === name)
    ) {
      linked.push({ name });
    }
  }
  const notLinked = notLinkedMatch[1]
    .replace(/\r?\n/gu, " ")
    .replace(/\s+and\s+/gu, ", ")
    .split(",")
    .map((component) => component.trim())
    .filter(Boolean);
  if (linked.length === 0 || notLinked.length === 0) {
    throw new Error("FFmpeg NOTICE.txt component inventory is incomplete.");
  }
  return { linked, notLinked };
}

import { requestUrl, TFolder, Setting, Vault, normalizePath } from "obsidian";
import { FormatImporter } from "../format-importer";
import { ImportContext } from "../main";

export default class NotionApiImporter extends FormatImporter {
  private token: string = "";
  private databaseId: string = "";
  private attachmentFolder: string = "Notion Import";

  init(): void {
    this.addOutputLocationSetting("Notion Import");

    new Setting(this.modal.contentEl)
      .setName("Notion Integration Token")
      .setDesc("Paste your Notion API token")
      .addText(text => text.onChange(v => this.token = v.trim()));

    new Setting(this.modal.contentEl)
      .setName("Database ID")
      .setDesc("Paste your Notion Database ID")
      .addText(text => text.onChange(v => this.databaseId = v.trim()));

    new Setting(this.modal.contentEl)
      .setName("Root folder")
      .setDesc("Main folder to store notes and attachments")
      .addText(text => text.setValue(this.attachmentFolder).onChange(v => this.attachmentFolder = v.trim()));
  }

  getName(): string { return "Notion (via API)"; }
  getFileExtensions(): string[] { return []; }

  async import(ctx: ImportContext): Promise<void> {
    if (!this.token || !this.databaseId) {
      ctx.status("❌ Configure token and databaseId before importing");
      return;
    }

    const dbId = this.databaseId.trim();

    // --- fetch database metadata ---
    const dbRes = await requestUrl({
      url: `https://api.notion.com/v1/databases/${dbId}`,
      headers: {
        "Authorization": `Bearer ${this.token}`,
        "Notion-Version": "2022-06-28",
        "Accept": "*/*",
        "Content-Type": "application/json",
      },
      throw: false
    });
    if (dbRes.status !== 200) {
      ctx.reportFailed(dbId, "Error fetching database");
      return;
    }
    const db = dbRes.json;

    // --- fetch pages ---
    const pagesRes = await requestUrl({
      url: `https://api.notion.com/v1/databases/${dbId}/query`,
      method: "POST",
      headers: {
        "Authorization": `Bearer ${this.token}`,
        "Notion-Version": "2022-06-28",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({}),
      throw: false
    });
    if (pagesRes.status !== 200) {
      ctx.reportFailed(dbId, "Error fetching pages");
      return;
    }
    const pages = pagesRes.json.results;
    const total = pages.length;
    let current = 0;

    const folder = await this.getOutputFolder();

    for (const page of pages) {
      if (ctx.isCancelled()) break;
      current++;

      try {
        const title = page.properties?.Name?.title?.[0]?.plain_text || "Untitled";

        // --- YAML frontmatter ---
        const yamlProps = this.propertiesToYAML(page.properties);
        let md = `---\ntitle: ${title}\n${yamlProps}\nNotion: true\n---\n\n`;

        // --- Media index ---
        const filesProp = page.properties?.["Files"] || page.properties?.["Arquivos e mídia"];
        if (filesProp && filesProp.files?.length) {
          md += "## Attachments\n";
          for (const f of filesProp.files) {
            const filename = f.name;
            const subPath = normalizePath(`${this.attachmentFolder}/Attachments/${title}/assets/${filename}`);
            md += `- ${filename}\n  ![[${subPath}]]\n`;
          }
          md += "\n";
        }

        md += `# ${title}\n\n`;

        // --- blocks ---
        const blocks = await this.getBlocks(page.id);
        for (const b of blocks) {
          md += await this.blockToMarkdownWithCtx(b, this.vault, this.attachmentFolder, title, ctx);
        }

        // --- save note ---
        await this.saveAsMarkdownFile(folder as TFolder, title, md);

        // --- download files from property "files" into note-specific folder
        await this.downloadPropertyFiles(page.properties, title, ctx);

        ctx.reportNoteSuccess(title);
      } catch (err) {
        ctx.reportFailed(page.id, err);
      }

      ctx.reportProgress(current, total);
    }

    // --- .base file ---
    try {
      const base = this.convertDatabaseToBase(db, pages);
      await this.app.vault.create(`${folder?.path}/${db.id}.base`, base);
    } catch (err) {
      ctx.reportFailed("base-file", err);
    }
  }

  // --- Helpers --- //

  private async getBlocks(pageId: string): Promise<any[]> {
    const res = await requestUrl({
      url: `https://api.notion.com/v1/blocks/${pageId}/children?page_size=100`,
      headers: { "Authorization": `Bearer ${this.token}`, "Notion-Version": "2022-06-28" }
    });
    return res.json.results || [];
  }

  private renderRichText(arr: any[]): string {
    if (!arr) return "";
    return arr.map(t => {
      let text = t.plain_text || "";
      if (t.annotations) {
        if (t.annotations.bold) text = `**${text}**`;
        if (t.annotations.italic) text = `*${text}*`;
        if (t.annotations.strikethrough) text = `~~${text}~~`;
        if (t.annotations.code) text = `\`${text}\``;
      }
      if (t.href) text = `[${text}](${t.href})`;
      return text;
    }).join("");
  }

  private async blockToMarkdownWithCtx(
    block: any,
    vault: Vault,
    attachmentFolder: string,
    noteTitle: string,
    ctx: ImportContext
  ): Promise<string> {
    const { type } = block;
    const b = block[type];

    switch (type) {
      case "paragraph": return this.renderRichText(b.rich_text) + "\n";
      case "heading_1": return `# ${this.renderRichText(b.rich_text)}\n`;
      case "heading_2": return `## ${this.renderRichText(b.rich_text)}\n`;
      case "heading_3": return `### ${this.renderRichText(b.rich_text)}\n`;
      case "bulleted_list_item": return `- ${this.renderRichText(b.rich_text)}\n`;
      case "numbered_list_item": return `1. ${this.renderRichText(b.rich_text)}\n`;
      case "to_do": return `- [${b.checked ? "x" : " "}] ${this.renderRichText(b.rich_text)}\n`;
      case "quote": return `> ${this.renderRichText(b.rich_text)}\n`;

      case "code":
        return `\`\`\`${b.language}\n${this.renderRichText(b.rich_text)}\n\`\`\`\n`;

      case "divider": return `---\n`;

      // --- Attachments (image, file, pdf, audio, video) ---
      case "image":
      case "file":
      case "pdf":
      case "audio":
      case "video": {
        const url = b.type === "external" ? b.external.url : b.file.url;

        let ext = "";
        switch (type) {
          case "image": ext = ".png"; break;
          case "pdf": ext = ".pdf"; break;
          case "audio": ext = ".mp3"; break;
          case "video": ext = ".mp4"; break;
          case "file": {
            const raw = url.split("?")[0];
            ext = raw.includes(".") ? raw.substring(raw.lastIndexOf(".")) : "";
            break;
          }
        }

        const baseFolder = normalizePath(`${attachmentFolder}/Attachments/${noteTitle}/assets`);
        if (!vault.getAbstractFileByPath(baseFolder)) {
          await vault.createFolder(baseFolder);
        }

        const filename = `${block.id}${ext}`;
        const destPath = normalizePath(`${baseFolder}/${filename}`);

        try {
          const res = await requestUrl({ url });
          await vault.createBinary(destPath, res.arrayBuffer);

          ctx.reportAttachmentSuccess(filename);

          // embed relativo do Obsidian
          return `![[${destPath}]]\n`;
        } catch (err) {
          ctx.reportFailed(filename, err);
          return `[Download ${type}](${url})\n`;
        }
      }

      // --- Advanced blocks remain unchanged ---
      case "table": {
        const rowsRes = await requestUrl({
          url: `https://api.notion.com/v1/blocks/${block.id}/children?page_size=100`,
          headers: {
            "Authorization": `Bearer ${this.token}`,
            "Notion-Version": "2022-06-28"
          }
        });
        const rows = rowsRes.json.results || [];
        let md = "";
        for (let i = 0; i < rows.length; i++) {
          const row = rows[i];
          if (row.type === "table_row") {
            const cells = row.table_row.cells.map((c: any[]) => this.renderRichText(c));
            md += `| ${cells.join(" | ")} |\n`;
            if (i === 0) md += `| ${cells.map(() => "---").join(" | ")} |\n`;
          }
        }
        return md + "\n";
      }

      case "callout": {
        const text = this.renderRichText(b.rich_text);
        const icon = b.icon?.emoji || "ℹ️";
        return `> [!note] ${icon} ${text}\n`;
      }

      case "equation": {
        return `$${b.expression} $\n`;
      }

      case "toggle": {
        const text = this.renderRichText(b.rich_text);
        const childrenRes = await requestUrl({
          url: `https://api.notion.com/v1/blocks/${block.id}/children?page_size=100`,
          headers: {
            "Authorization": `Bearer ${this.token}`,
            "Notion-Version": "2022-06-28"
          }
        });
        const children = childrenRes.json.results || [];
        let childContent = "";
        for (const child of children) {
          childContent += await this.blockToMarkdownWithCtx(child, vault, attachmentFolder, noteTitle, ctx);
        }
        return `> [!toggle] ${text}\n${childContent}\n`;
      }
      case "column_list":
      case "column": {
        const childrenRes = await requestUrl({
          url: `https://api.notion.com/v1/blocks/${block.id}/children?page_size=100`,
          headers: {
            "Authorization": `Bearer ${this.token}`,
            "Notion-Version": "2022-06-28"
          }
        });
        const children = childrenRes.json.results || [];
        let content = "";
        for (const child of children) {
          content += await this.blockToMarkdownWithCtx(child, vault, attachmentFolder, noteTitle, ctx);
        }
        return content;
      }

      case "bookmark": {
        return `[${b.caption?.[0]?.plain_text || b.url}](${b.url})\n`;
      }

      default: return `*Not implemented (${type})*\n`;
    }
  }

  private propertiesToYAML(props: any): string {
    const lines: string[] = [];
    for (const [name, prop] of Object.entries<any>(props)) {
      let val: any = "";
      switch (prop.type) {
        case "title": val = prop.title.map((t: any) => t.plain_text).join(" "); break;
        case "rich_text": val = prop.rich_text.map((t: any) => t.plain_text).join(" "); break;
        case "number": val = prop.number ?? ""; break;
        case "select": val = prop.select?.name ?? ""; break;
        case "multi_select": val = prop.multi_select.map((s: any) => s.name).join(", "); break;
        case "date": val = prop.date?.start ?? ""; break;
        case "checkbox": val = prop.checkbox ? true : false; break;
        case "url": val = prop.url ?? ""; break;
        case "email": val = prop.email ?? ""; break;
        case "phone_number": val = prop.phone_number ?? ""; break;
        case "status": val = prop.status?.name ?? ""; break;
        case "people": val = prop.people.map((p: any) => p.name || p.id).join(", "); break;
        case "relation": val = prop.relation.map((r: any) => r.id).join(", "); break;
        case "formula":
          if (prop.formula.boolean !== undefined) val = `"computed: ${prop.formula.boolean}"`;
          else if (prop.formula.string) val = `"computed: ${prop.formula.string}"`;
          else if (prop.formula.number !== undefined) val = `"computed: ${prop.formula.number}"`;
          else val = "\"[Formula property: computed in Base]\"";
          break;
        case "files":
          if (prop.files.length) {
            val = prop.files.map((f: any) => f.name).join(", ");
          } else {
            val = "";
          }
          break;
        default: val = prop[prop.type] ?? "";
      }
      if (val === true || val === false) {
        lines.push(`${name}: ${val}`);
      } else if (val === "") {
        lines.push(`${name}:`);
      } else {
        lines.push(`${name}: ${val}`);
      }
    }
    return lines.join("\n");
  }

  private async downloadPropertyFiles(props: any, noteTitle: string, ctx: ImportContext): Promise<void> {
    const baseFolder = normalizePath(`${this.attachmentFolder}/Attachments/${noteTitle}/assets`);
    if (!this.vault.getAbstractFileByPath(baseFolder)) {
      await this.vault.createFolder(baseFolder);
    }

    for (const [_, prop] of Object.entries<any>(props)) {
      if (prop.type === "files" && prop.files.length) {
        for (const f of prop.files) {
          const url = f.file?.url || f.external?.url;
          const filename = f.name || url.split("?")[0].split("/").pop();
          const destPath = normalizePath(`${baseFolder}/${filename}`);

          try {
            const res = await requestUrl({ url });
            await this.vault.createBinary(destPath, res.arrayBuffer);
            ctx.reportAttachmentSuccess(filename);
          } catch (err) {
            ctx.reportFailed(filename, err);
          }
        }
      }
    }
  }

  // --- NEW: Convert Notion formulas into Base formulas ---
  private convertNotionFormulaToBase(formula: any, propertyName: string): { formulaName: string, formulaCode: string } | null {
    if (!formula || !formula.expression) return null;
    let expr = formula.expression;

    expr = expr.replace(/prop\("([^"]+)"\)/g, "$1");
    expr = expr.replace(/empty\(([^)]+)\)/g, "$1.isEmpty()");
    expr = expr.replace(/now\(\)/g, "now()");
    expr = expr.replace(/today\(\)/g, "today()");

    return {
      formulaName: `formula_${propertyName}`,
      formulaCode: expr
    };
  }

  private convertDatabaseToBase(db: any, pages: any[]): string {
    const lines: string[] = [];

    // --- metadata ---
    lines.push("type: database");
    lines.push(`id: ${db.id}`);
    lines.push(`name: ${db.title?.[0]?.plain_text || "Database"}`);
    lines.push("");

    // --- columns ---
    lines.push("columns:");
    for (const [name, prop] of Object.entries<any>(db.properties)) {
      lines.push(`  - id: ${name}`);
      lines.push(`    name: ${name}`);
      lines.push(`    type: ${prop.type}`);
    }
    lines.push(`  - id: Notion\n    name: Notion\n    type: text`);
    lines.push("");

    // --- files ---
    lines.push("files:");
    for (const p of pages) {
      const fname = p.properties?.Name?.title?.[0]?.plain_text || p.id;
      lines.push(`  - ${fname}.md`);
    }
    lines.push("");

    // --- rows (snapshot of current values) ---
    lines.push("rows:");
    for (const p of pages) {
      const fname = p.properties?.Name?.title?.[0]?.plain_text || p.id;
      lines.push(`  - file: ${fname}.md`);
      for (const [propName, prop] of Object.entries<any>(p.properties)) {
        let val: any = "";
        switch (prop.type) {
          case "title": val = prop.title.map((t: any) => t.plain_text).join(" "); break;
          case "rich_text": val = prop.rich_text.map((t: any) => t.plain_text).join(" "); break;
          case "number": val = prop.number ?? ""; break;
          case "select": val = prop.select?.name ?? ""; break;
          case "multi_select": val = prop.multi_select.map((s: any) => s.name).join(", "); break;
          case "date": val = prop.date?.start ?? ""; break;
          case "checkbox": val = prop.checkbox; break;
          case "url": val = prop.url ?? ""; break;
          case "email": val = prop.email ?? ""; break;
          case "phone_number": val = prop.phone_number ?? ""; break;
          case "status": val = prop.status?.name ?? ""; break;
          case "people": val = prop.people.map((p: any) => p.name || p.id).join(", "); break;
          case "relation": val = prop.relation.map((r: any) => r.id).join(", "); break;
          case "formula":
            if (prop.formula.boolean !== undefined) val = `"computed: ${prop.formula.boolean}"`;
            else if (prop.formula.string) val = `"computed: ${prop.formula.string}"`;
            else if (prop.formula.number !== undefined) val = `"computed: ${prop.formula.number}"`;
            else val = '"computed"';
            break;
          case "files":
            val = prop.files.map((f: any) => f.name).join(", ");
            break;
          default:
            val = prop[prop.type] ?? "";
        }

        if (val !== "" && val !== undefined) {
          lines.push(`    ${propName}: ${val}`);
        }
      }
    }
    lines.push("");

    // --- formulas ---
    const formulas: string[] = [];
    for (const [name, prop] of Object.entries<any>(db.properties)) {
      if (prop.type === "formula") {
        const conv = this.convertNotionFormulaToBase(prop.formula, name);
        if (conv) {
          formulas.push(`  ${conv.formulaName}: '${conv.formulaCode}'`);
        }
      }
    }
    if (formulas.length) {
      lines.push("formulas:");
      lines.push(...formulas);
      lines.push("");
    }

    // --- views ---
    lines.push("views:");
    lines.push("  - type: cards");
    lines.push(`    name: ${db.title?.[0]?.plain_text || "Imported Cards"}`);
    lines.push("    filters:");
    lines.push("      or:");
    lines.push("        - Notion == true");
    lines.push("    order:");
    lines.push("      - file.name");
    lines.push("    sort: []");

    return lines.join("\n");
  }
}
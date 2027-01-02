/** Adapt the pinned nested prompt entry point to the Worker thread file store. */
export function subpromptAttachmentPatch(part, source, replace) {
  if (part !== "runtime") return source;
  source = 'import { projectAttachments, subPromptAttachments } from "../prompt-attachments.ts";\n' + source;
  source = replace(source, `        const initProperty = config.initUserMessageProperty;
        const userContent = initProperty ? asText(args[initProperty]) : JSON.stringify(validated.value);`,
    `        // Use the parsed value for both projections. Reading raw args here
        // would discard schema transforms and resurrect stripped properties.
        const input = validated.value;
        const selected = key => key && input != null && Object.hasOwn(input, key) ? input[key] : undefined;
        const initProperty = config.initUserMessageProperty;
        const userContent = initProperty ? asText(selected(initProperty)) : JSON.stringify(input);`);
  source = replace(source, `        const tools = (prompt.tools ?? [])
            .map((entry) => (typeof entry === 'string' ? entry : entry.name))
            .filter((name) => !LIFECYCLE_TOOLS.has(name))
            .map((name) => this.globalToolSpec(name))
            .filter((tool) => tool !== null);
        const messages = [
            { role: 'system', content: await this.renderPrompt(thread, prompt, new Set()) },
            { role: 'user', content: userContent },
        ];`, `        let initial;
        try {
            const attachments = subPromptAttachments(selected(config.initAttachmentsProperty), thread.files);
            initial = projectAttachments(userContent, attachments, thread.files, model.capabilities?.supportsImages ?? false);
        }
        catch (error) {
            return { status: 'error', error: errorMessage(error) };
        }
        const tools = (prompt.tools ?? []).flatMap(entry => {
            const name = typeof entry === 'string' ? entry : entry.name;
            if (LIFECYCLE_TOOLS.has(name)) return [];
            const tool = this.globalToolSpec(name);
            if (!tool) return [];
            return [tool.kind === 'prompt' && typeof entry !== 'string' ? { ...tool, config: entry } : tool];
        });
        const messages = [
            { role: 'system', content: await this.renderPrompt(thread, prompt, new Set()) },
            { role: 'user', content: initial },
        ];`);
  return replace(source, `    async contentFor(message, recentImage, model) {
        const text = message.content ?? '';
        const attachments = message.attachments ?? [];
        if (!attachments.length)
            return text;
        const supportsImages = model?.capabilities?.supportsImages ?? false;
        const parts = [];
        if (text)
            parts.push({ type: 'text', text });
        for (const attachment of attachments) {
            const isImage = attachment.mimeType?.startsWith('image/');
            if (isImage && recentImage && supportsImages) {
                const data = this.thread.files.readFile(attachment.path);
                if (data) {
                    parts.push({
                        type: 'image',
                        data: Buffer.from(data).toString('base64'),
                        mediaType: attachment.mimeType,
                    });
                    continue;
                }
            }
            parts.push({ type: 'text', text: \`[\${isImage ? 'image' : 'file'}: \${attachment.name}]\` });
        }
        return parts.length === 1 && parts[0].type === 'text' ? String(parts[0].text) : parts;
    }`, `    async contentFor(message, recentImage, model) {
        return projectAttachments(message.content ?? '', message.attachments ?? [], this.thread.files,
            recentImage && (model?.capabilities?.supportsImages ?? false));
    }`);
}

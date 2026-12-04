function escapeXmlAttr(value: string | number | boolean): string {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/'/g, "&apos;");
}

export function buildRoutingPlanXml(routingPlanId: number): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    "<Response>",
    `  <RoutingPlan id="${escapeXmlAttr(routingPlanId)}"/>`,
    "</Response>",
  ].join("\n");
}

export function buildVoicemailXml(options: {
  readonly announcementPromptId?: number;
  readonly voicemailAsAttachment?: boolean;
}): string {
  const attrs: string[] = ['voicemail="true"'];
  if (options.announcementPromptId !== undefined) {
    attrs.push(`voicemail_announcement="${escapeXmlAttr(options.announcementPromptId)}"`);
  }
  if (options.voicemailAsAttachment) {
    attrs.push('voicemail_as_attachment="true"');
  }

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    "<Response>",
    `  <Forward ${attrs.join(" ")}/>`,
    "</Response>",
  ].join("\n");
}

export function buildEmptyResponseXml(): string {
  return '<?xml version="1.0" encoding="UTF-8"?>\n<Response/>';
}

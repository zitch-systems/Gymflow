/**
 * The write tools — Meta CONFIGURATION only.
 *
 * Scope, and the reasoning behind where the line sits:
 *
 *   IN  message templates (create / edit / delete), the public business
 *       profile, Flows (create / update JSON / publish / deprecate),
 *       sending text and template messages, media upload/delete, and
 *       phone number display-name updates.
 *   OUT webhook subscribe / unsubscribe. The same WABA carries the live
 *       customer channel; unsubscribing it stops every inbound message
 *       being processed, with no error anywhere — a silent outage.
 *       Changing that stays a deliberate act in WhatsApp Manager.
 *   OUT phone number registration, token rotation, payments.
 *
 * Every tool here is registered ONLY when config.readOnly is false, and every
 * one takes a `confirm` argument that must restate the exact resource being
 * changed. The interlock is not about a human typo — it is about an AI acting
 * on a misread instruction. "Tidy up the old flows" should not be one
 * inference away from deprecating the Flow that booking depends on.
 */
import type { Config } from '../config.js';
import { graphDelete, graphGet, graphPost, graphPostMultipart } from '../metaClient.js';
import type {
  CreateFlowInput,
  CreateMessageTemplateInput,
  DeleteMessageTemplateInput,
  DeprecateFlowInput,
  PublishFlowInput,
  UpdateBusinessProfileInput,
  UpdateFlowJsonInput,
  UpdateMessageTemplateInput,
  UpdatePhoneNumberNameInput,
} from '../schemas.js';

export class ConfirmationError extends Error {
  constructor(expected: string, got: string) {
    super(
      `Confirmation mismatch: this call would change "${expected}", but confirm was ` +
        `"${got}". Re-issue with confirm set to exactly "${expected}" if that is genuinely ` +
        'the resource you mean to change.',
    );
    this.name = 'ConfirmationError';
  }
}

export function assertConfirmed(config: Config, expected: string, got: string): void {
  if (!config.requireWriteConfirmation) return;
  if (got !== expected) throw new ConfirmationError(expected, got);
}

// ------------------------------------------------------------ GymFlow pin
// Flow writes act only on GymFlow's own WhatsApp Business Account: the one in
// META_WABA_ID. A token can often reach more than one WABA (a Business Manager
// with several), and a Flow ID on its own says nothing about whose Flow it is,
// so "publish 1234" must not be able to touch someone else's Flow. This check
// does not depend on the confirm interlock and cannot be turned off.
export class NotGymflowFlowError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NotGymflowFlowError';
  }
}

/** A caller mistake the tool can explain (as opposed to an internal fault). */
export class ToolInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ToolInputError';
  }
}

export function assertGymflowWaba(config: Config, wabaId: string | undefined): string {
  const target = wabaId ?? config.metaWabaId;
  if (target !== config.metaWabaId) {
    throw new NotGymflowFlowError(
      `Refusing to write to WhatsApp Business Account ${target}: this connector only changes ` +
        `GymFlow's own account (${config.metaWabaId}).`,
    );
  }
  return target;
}

export async function assertGymflowFlow(config: Config, flowId: string): Promise<{ name: string | undefined; status: string | undefined }> {
  let after: string | undefined;
  // A WABA holds a handful of Flows; page defensively but finitely.
  for (let page = 0; page < 10; page++) {
    const raw = (await graphGet(config, `${config.metaWabaId}/flows`, {
      fields: 'id,name,status',
      limit: 100,
      ...(after ? { after } : {}),
    })) as { data?: Array<{ id?: string; name?: string; status?: string }>; paging?: { cursors?: { after?: string }; next?: string } };
    const hit = (raw.data ?? []).find((f) => f.id === flowId);
    if (hit) return { name: hit.name, status: hit.status };
    after = raw.paging?.next ? raw.paging?.cursors?.after : undefined;
    if (!after) break;
  }
  throw new NotGymflowFlowError(
    `Flow ${flowId} is not one of GymFlow's Flows (WhatsApp Business Account ${config.metaWabaId}). ` +
      'Nothing was changed. Use list_whatsapp_flows to find the right Flow ID.',
  );
}

/**
 * A phone number ID is only writable when it is GymFlow's own: the configured
 * META_PHONE_NUMBER_ID, or one listed under META_WABA_ID. Sends, profile
 * edits, media and the Flow encryption key all hang off a phone number, so an
 * unchecked ID would let a call act as another business on the same token.
 */
export async function assertGymflowPhoneNumber(
  config: Config,
  phoneNumberId: string | undefined,
): Promise<string> {
  const target = phoneNumberId ?? config.metaPhoneNumberId;
  if (target === config.metaPhoneNumberId) return target;
  let after: string | undefined;
  for (let page = 0; page < 10; page++) {
    const raw = (await graphGet(config, `${config.metaWabaId}/phone_numbers`, {
      fields: 'id',
      limit: 100,
      ...(after ? { after } : {}),
    })) as { data?: Array<{ id?: string }>; paging?: { cursors?: { after?: string }; next?: string } };
    if ((raw.data ?? []).some((n) => n.id === target)) return target;
    after = raw.paging?.next ? raw.paging?.cursors?.after : undefined;
    if (!after) break;
  }
  throw new NotGymflowFlowError(
    `Phone number ${target} is not one of GymFlow's numbers (WhatsApp Business Account ` +
      `${config.metaWabaId}). Nothing was changed or sent.`,
  );
}

/** A template ID is only editable when it is listed under GymFlow's WABA. */
export async function assertGymflowTemplate(config: Config, templateId: string): Promise<void> {
  let after: string | undefined;
  for (let page = 0; page < 20; page++) {
    const raw = (await graphGet(config, `${config.metaWabaId}/message_templates`, {
      fields: 'id',
      limit: 100,
      ...(after ? { after } : {}),
    })) as { data?: Array<{ id?: string }>; paging?: { cursors?: { after?: string }; next?: string } };
    if ((raw.data ?? []).some((t) => t.id === templateId)) return;
    after = raw.paging?.next ? raw.paging?.cursors?.after : undefined;
    if (!after) break;
  }
  throw new NotGymflowFlowError(
    `Template ${templateId} is not one of GymFlow's templates (WhatsApp Business Account ` +
      `${config.metaWabaId}). Nothing was changed.`,
  );
}

// ------------------------------------------------------- message templates
export interface CreateTemplateResult {
  action: 'create_message_template';
  wabaId: string;
  name: string;
  id: string | undefined;
  status: string | undefined;
  category: string | undefined;
}

export async function createMessageTemplate(
  config: Config,
  input: CreateMessageTemplateInput,
): Promise<CreateTemplateResult> {
  assertConfirmed(config, input.name, input.confirm);
  const wabaId = assertGymflowWaba(config, input.wabaId);
  const res = (await graphPost(config, `${wabaId}/message_templates`, {
    name: input.name,
    language: input.language,
    category: input.category,
    components: input.components,
  })) as { id?: string; status?: string; category?: string };
  return {
    action: 'create_message_template',
    wabaId,
    name: input.name,
    id: res.id,
    status: res.status,
    category: res.category,
  };
}

export interface UpdateTemplateResult {
  action: 'update_message_template';
  templateId: string;
  success: boolean;
  note: string;
}

export async function updateMessageTemplate(
  config: Config,
  input: UpdateMessageTemplateInput,
): Promise<UpdateTemplateResult> {
  assertConfirmed(config, input.templateId, input.confirm);
  await assertGymflowTemplate(config, input.templateId);
  const body: Record<string, unknown> = {};
  if (input.components) body.components = input.components;
  if (input.category) body.category = input.category;
  const res = (await graphPost(config, input.templateId, body)) as { success?: boolean };
  return {
    action: 'update_message_template',
    templateId: input.templateId,
    success: res.success !== false,
    note:
      'Editing an approved template sends it back through Meta review, and a template can ' +
      'only be edited a limited number of times per period.',
  };
}

export interface DeleteTemplateResult {
  action: 'delete_message_template';
  wabaId: string;
  name: string;
  success: boolean;
  note: string;
}

export async function deleteMessageTemplate(
  config: Config,
  input: DeleteMessageTemplateInput,
): Promise<DeleteTemplateResult> {
  assertConfirmed(config, input.name, input.confirm);
  const wabaId = assertGymflowWaba(config, input.wabaId);
  const res = (await graphDelete(config, `${wabaId}/message_templates`, {
    name: input.name,
    ...(input.hsmId ? { hsm_id: input.hsmId } : {}),
  })) as { success?: boolean };
  return {
    action: 'delete_message_template',
    wabaId,
    name: input.name,
    success: res.success !== false,
    note:
      'Deleting by name removes EVERY language version of that template. Any message send ' +
      'naming it will fail from now on.',
  };
}

// -------------------------------------------------------- business profile
export interface UpdateProfileResult {
  action: 'update_whatsapp_business_profile';
  phoneNumberId: string;
  updatedFields: string[];
  success: boolean;
}

export async function updateBusinessProfile(
  config: Config,
  input: UpdateBusinessProfileInput,
): Promise<UpdateProfileResult> {
  const phoneNumberId = input.phoneNumberId ?? config.metaPhoneNumberId;
  assertConfirmed(config, phoneNumberId, input.confirm);
  await assertGymflowPhoneNumber(config, phoneNumberId);

  const body: Record<string, unknown> = { messaging_product: 'whatsapp' };
  const fields: string[] = [];
  for (const key of ['about', 'address', 'description', 'email', 'vertical'] as const) {
    const value = input[key];
    if (value !== undefined) {
      body[key] = value;
      fields.push(key);
    }
  }
  if (input.websites) {
    body.websites = input.websites;
    fields.push('websites');
  }
  if (fields.length === 0) {
    throw new ToolInputError('Nothing to update: supply at least one profile field.');
  }

  const res = (await graphPost(config, `${phoneNumberId}/whatsapp_business_profile`, body)) as {
    success?: boolean;
  };
  return {
    action: 'update_whatsapp_business_profile',
    phoneNumberId,
    updatedFields: fields,
    success: res.success !== false,
  };
}

// ------------------------------------------------------------------ Flows
export interface CreateFlowResult {
  action: 'create_whatsapp_flow';
  wabaId: string;
  name: string;
  id: string | undefined;
}

export async function createFlow(config: Config, input: CreateFlowInput): Promise<CreateFlowResult> {
  assertConfirmed(config, input.name, input.confirm);
  const wabaId = assertGymflowWaba(config, input.wabaId);
  const res = (await graphPost(config, `${wabaId}/flows`, {
    name: input.name,
    categories: input.categories,
  })) as { id?: string };
  return { action: 'create_whatsapp_flow', wabaId, name: input.name, id: res.id };
}

export interface UpdateFlowJsonResult {
  action: 'update_whatsapp_flow_json';
  flowId: string;
  endpointUri: string | undefined;
  success: boolean;
  validationErrors: string[];
  note: string;
}

export async function updateFlowJson(
  config: Config,
  input: UpdateFlowJsonInput,
): Promise<UpdateFlowJsonResult> {
  assertConfirmed(config, input.flowId, input.confirm);

  let parsed: unknown;
  try {
    parsed = JSON.parse(input.flowJson);
  } catch (err) {
    throw new ToolInputError(`flowJson is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  const doc = parsed as { screens?: unknown[]; routing_model?: unknown };
  if (!Array.isArray(doc.screens) || doc.screens.length === 0) {
    throw new ToolInputError('flowJson has no "screens" array — refusing to upload a Flow with no screens.');
  }
  await assertGymflowFlow(config, input.flowId);

  if (input.endpointUri) {
    await graphPost(config, input.flowId, { endpoint_uri: input.endpointUri });
  }

  // Meta takes the Flow JSON only as a file part; a JSON body is refused with
  // a generic "unknown error".
  const res = (await graphPostMultipart(
    config,
    `${input.flowId}/assets`,
    { name: 'flow.json', asset_type: 'FLOW_JSON' },
    'file',
    new Blob([input.flowJson], { type: 'application/json' }),
    'flow.json',
  )) as { success?: boolean; validation_errors?: Array<{ error?: string; message?: string; error_type?: string }> };

  return {
    action: 'update_whatsapp_flow_json',
    flowId: input.flowId,
    endpointUri: input.endpointUri,
    success: res.success !== false,
    validationErrors: (res.validation_errors ?? [])
      .map((e) => [e.error_type, e.error ?? e.message].filter(Boolean).join(': '))
      .filter(Boolean)
      .slice(0, 20),
    note:
      'Uploading replaces the draft Flow JSON. It does NOT go live until publish_whatsapp_flow ' +
      'is called, and Meta refuses a publish while validation_errors is non-empty.',
  };
}

export interface PublishFlowResult {
  action: 'publish_whatsapp_flow';
  flowId: string;
  success: boolean;
  note: string;
}

export async function publishFlow(config: Config, input: PublishFlowInput): Promise<PublishFlowResult> {
  assertConfirmed(config, input.flowId, input.confirm);
  await assertGymflowFlow(config, input.flowId);
  const res = (await graphPost(config, `${input.flowId}/publish`, {})) as { success?: boolean };
  return {
    action: 'publish_whatsapp_flow',
    flowId: input.flowId,
    success: res.success !== false,
    note:
      'The published Flow is now live for customers. A published Flow can no longer be edited ' +
      'in place — further changes need a new Flow version.',
  };
}

export interface DeprecateFlowResult {
  action: 'deprecate_whatsapp_flow';
  flowId: string;
  success: boolean;
  note: string;
}

export async function deprecateFlow(
  config: Config,
  input: DeprecateFlowInput,
): Promise<DeprecateFlowResult> {
  assertConfirmed(config, input.flowId, input.confirm);
  await assertGymflowFlow(config, input.flowId);
  const res = (await graphPost(config, `${input.flowId}/deprecate`, {})) as { success?: boolean };
  return {
    action: 'deprecate_whatsapp_flow',
    flowId: input.flowId,
    success: res.success !== false,
    note:
      'IRREVERSIBLE. Customers already inside a session may continue, but no new session can ' +
      'open on this Flow. If this is the Flow that booking or check-in depends on, that ' +
      'journey is now broken until another Flow is published and the Flow ID is repointed.',
  };
}

// ------------------------------------------------- phone number display name
export interface UpdatePhoneNumberNameResult {
  action: 'update_phone_number_name';
  phoneNumberId: string;
  verifiedName: string;
  success: boolean;
  note: string;
}

export async function updatePhoneNumberName(
  config: Config,
  input: UpdatePhoneNumberNameInput,
): Promise<UpdatePhoneNumberNameResult> {
  const phoneNumberId = input.phoneNumberId ?? config.metaPhoneNumberId;
  assertConfirmed(config, input.verifiedName, input.confirm);
  await assertGymflowPhoneNumber(config, phoneNumberId);
  const res = (await graphPost(config, phoneNumberId, {
    verified_name: input.verifiedName,
  })) as { success?: boolean };
  return {
    action: 'update_phone_number_name',
    phoneNumberId,
    verifiedName: input.verifiedName,
    success: res.success !== false,
    note:
      'The name change is subject to Meta review before it goes live. Check name_status via ' +
      'list_whatsapp_phone_numbers to track the review outcome.',
  };
}

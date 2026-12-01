'use strict';

const { timedFetch } = require('./http');
const { reserveAiCall } = require('./aiQuota');
// Longest a single AI call may take before the next key is tried (env AI_TIMEOUT_MS).
const AI_TIMEOUT_MS = Number(process.env.AI_TIMEOUT_MS) >= 1000 ? Number(process.env.AI_TIMEOUT_MS) : 60000;

/**
 * v1.2.7: the site-generation pipeline (validate the submitted form,
 * process image uploads, run AI content-fill if the type has it enabled,
 * substitute into the type's active template), extracted UNCHANGED from
 * routes/apiBuild.js's POST /:slug/generate handler so two callers share
 * exactly one implementation:
 *   - routes/apiBuild.js        (the public build flow)
 *   - routes/adminTestDeploy.js (the admin-only test deploy)
 * The admin test deploy has to exercise the same field validation, the
 * same AI prompts/provider fallthrough and the same template substitution a
 * real visitor's build does -- otherwise it would be testing something
 * other than what customers actually get. What deliberately stays in
 * routes/apiBuild.js: the website-type lookup (public requires is_active,
 * admin test deploy does not), the per-IP rate limiting, and the response
 * shaping.
 */

const multer = require('multer');
const { z } = require('zod');
const { getPool } = require('../db/init');
const { getActiveProviderConfig } = require('./ai-provider');
const { substitutePlaceholders, substitutePlainText } = require('./template');
const { OPTION_BASED_FIELD_TYPES, MULTI_SELECT_FIELD_TYPES, FILE_UPLOAD_FIELD_TYPES } = require('./fieldTypes');
const { addTargetBlankToExternalLinks } = require('./externalLinks');
const { neutraliseDangerousLinks } = require('./siteSanitizer');

// v1.2.19: every rendered site passes through here before it leaves this file:
// links that would run script are neutralised (lib/siteSanitizer.js), then
// external links open in a new tab as before.
function finishRenderedHtml(html) {
  return addTargetBlankToExternalLinks(neutraliseDangerousLinks(html));
}
const { getSiteSettings } = require('./siteSettings');
const { processUploadedImage, ALLOWED_MIME_TYPES, MAX_UPLOAD_BYTES } = require('./imageProcessing');

// v1.2.6 (image field type): memory storage — a buffer is exactly what
// lib/imageProcessing.js's sharp pipeline needs, and nothing here is ever
// written to disk (the final, processed form is a base64 string embedded
// straight into the page, per Key Decision below). `limits.fileSize`
// enforces the per-image cap BEFORE any processing happens — multer aborts
// the upload stream mid-flight the moment a file exceeds it, so an
// oversized upload never reaches this app's memory in full, let alone gets
// decoded by sharp. `files`/`fields` are generous DoS-guard ceilings (well
// beyond any real template's field count), not real constraints on normal
// use — a website type with a genuine multi-image gallery-style form is
// just several separate 'image' fields, each well under these caps.
const imageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_BYTES, files: 20, fields: 100 },
  fileFilter: (req, file, cb) => {
    // Strict allow-list — SVG (can embed <script>, executes if ever opened
    // directly rather than only inline-rendered) and anything else outside
    // ALLOWED_MIME_TYPES is rejected outright, no sniffing, no exceptions.
    // A rejected file is dropped silently by multer (never added to
    // req.files) rather than raising an error here — recorded on the
    // request instead so the route handler below can report it as an
    // invalid field (distinct from "nothing was uploaded at all").
    if (!ALLOWED_MIME_TYPES.includes(file.mimetype)) {
      req.hcRejectedImageFields = req.hcRejectedImageFields || [];
      req.hcRejectedImageFields.push(file.fieldname);
      return cb(null, false);
    }
    cb(null, true);
  }
});

/**
 * Wraps multer so a request with no image fields (the common case — every
 * website type except ones with an 'image' field) passes through
 * untouched: multer only intercepts requests whose Content-Type is
 * multipart/form-data, and calls next() immediately with the body stream
 * still unread for anything else — express.json() right after this in the
 * route's middleware chain then parses a plain JSON request exactly as it
 * always has. A genuine multer failure (oversized file, too many parts) is
 * translated into a clear 4xx here rather than falling through to the
 * generic global error handler in server.js, which has no
 * MulterError-specific messaging.
 */
function handleImageUpload(req, res, next) {
  // v1.2.16.1: no browser compresses a request body; refuse one that claims to be.
  const enc = String(req.headers['content-encoding'] || '').trim().toLowerCase();
  if (enc && enc !== 'identity') {
    return res.status(415).json({ error: 'Compressed request bodies are not accepted.' });
  }
  imageUpload.any()(req, res, (err) => {
    if (!err) return next();
    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({ error: `Each image must be ${Math.floor(MAX_UPLOAD_BYTES / (1024 * 1024))}MB or smaller.` });
      }
      return res.status(400).json({ error: 'Invalid image upload.' });
    }
    return next(err);
  });
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// Field keys are dynamic (only known after querying this website type's
// template_fields), so this can't be a fully static schema. client_email
// is validated strictly; .catchall() validates every OTHER key generically.
// v1.0.8: a submitted value is now EITHER a string (every field type
// except checkboxes) OR an array of strings (checkboxes, multi-select) —
// the union covers both without needing a per-field-type schema, which
// isn't possible here anyway since field types are runtime DB state, not
// known until the query below. Required-field presence AND per-type shape
// validation (number/date/checkboxes/radio/dropdown) both happen after
// that query, in validateFieldValue below — this schema only guards the
// outer shape (right JS type, sane length/count bounds) before any of
// that runs.
const generateBodySchema = z
  .object({ client_email: z.string().trim().email().max(254) })
  .catchall(
    z.union([z.string().max(5000), z.array(z.string().max(500)).max(50)]).optional()
  );

const OUTPUT_TYPES = ['string', 'array_of_strings', 'array_of_objects'];

/**
 * Whether a submitted value counts as "present" for this field's type —
 * used both for the required-field check and to decide whether shape
 * validation below even needs to run (an empty, non-required field has
 * nothing to validate the shape of).
 */
function isValuePresent(fieldType, val) {
  if (MULTI_SELECT_FIELD_TYPES.includes(fieldType)) {
    return Array.isArray(val) && val.length > 0;
  }
  return typeof val === 'string' && val.trim() !== '';
}

/**
 * v1.0.8 Part A: per-field-type shape validation, run on any NON-EMPTY
 * submitted value regardless of whether the field is required — a
 * present-but-garbage value (a non-numeric "number" field, a checkbox
 * selection that isn't one of the configured options) is rejected the
 * same way an empty required field is, not just when required happens to
 * also be true. Returns true if valid.
 *
 * dropdown gets the same membership check as radio/checkboxes here too —
 * this closes a real pre-existing gap: dropdown values were previously
 * never checked against the field's own configured options at all, only
 * required-non-empty. A crafted request could submit any arbitrary string
 * for a dropdown field.
 */
function isValidFieldValue(field, val) {
  const type = field.field_type;

  if (type === 'number') {
    return typeof val === 'string' && val.trim() !== '' && Number.isFinite(Number(val));
  }

  if (type === 'date') {
    if (typeof val !== 'string' || !ISO_DATE_RE.test(val)) return false;
    const d = new Date(`${val}T00:00:00Z`);
    // Guards against Date's silent day/month overflow correction (e.g.
    // "2024-02-30" parses "successfully" as March 1st unless the
    // round-trip is checked against the original string).
    return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === val;
  }

  if (type === 'checkboxes') {
    const options = Array.isArray(field.dropdown_options) ? field.dropdown_options : [];
    return Array.isArray(val) && val.every(v => typeof v === 'string' && options.includes(v));
  }

  if (type === 'dropdown' || type === 'radio') {
    const options = Array.isArray(field.dropdown_options) ? field.dropdown_options : [];
    return typeof val === 'string' && options.includes(val);
  }

  // text, textarea, email, password — no shape constraint beyond the
  // outer schema's string/length bound already applied.
  return typeof val === 'string';
}

/**
 * Builds a JSON Schema description of the AI's expected output shape from
 * this website type's ai_output_fields, for embedding in the system
 * prompt (as explicit, machine-readable guidance the model can follow)
 * and for documentation purposes. Every field is required and
 * additionalProperties is false, matching the strict "exactly these keys,
 * nothing else" contract the original v1.0.5 prompt already used for flat
 * fields.
 */
function buildOutputSchema(outputFields) {
  const properties = {};
  const required = [];

  for (const f of outputFields) {
    required.push(f.output_key);

    if (f.output_type === 'array_of_strings') {
      properties[f.output_key] = {
        type: 'array',
        items: { type: 'string' },
        ...(f.description ? { description: f.description } : {})
      };
    } else if (f.output_type === 'array_of_objects') {
      const shape = f.object_shape || {};
      const subProps = {};
      const subRequired = [];
      for (const subKey of Object.keys(shape)) {
        subProps[subKey] = { type: 'string' };
        subRequired.push(subKey);
      }
      properties[f.output_key] = {
        type: 'array',
        items: { type: 'object', properties: subProps, required: subRequired, additionalProperties: false },
        ...(f.description ? { description: f.description } : {})
      };
    } else {
      properties[f.output_key] = {
        type: 'string',
        ...(f.description ? { description: f.description } : {})
      };
    }
  }

  return { type: 'object', properties, required, additionalProperties: false };
}

/**
 * Validates a parsed AI JSON response against the expected output field
 * shapes — every string field is actually a string, every array field is
 * actually an array of the right item shape. Mirrors the strictness of
 * the original v1.0.5 flat-field check (`typeof parsed[k] === 'string'`),
 * extended to the two new array shapes.
 */
function validateAiOutput(parsed, outputFields) {
  if (!parsed || typeof parsed !== 'object') return false;

  for (const f of outputFields) {
    const val = parsed[f.output_key];

    if (f.output_type === 'array_of_strings') {
      if (!Array.isArray(val) || !val.every(v => typeof v === 'string')) return false;
    } else if (f.output_type === 'array_of_objects') {
      if (!Array.isArray(val)) return false;
      const shapeKeys = Object.keys(f.object_shape || {});
      for (const item of val) {
        if (item === null || typeof item !== 'object') return false;
        for (const subKey of shapeKeys) {
          if (typeof item[subKey] !== 'string') return false;
        }
      }
    } else {
      if (typeof val !== 'string') return false;
    }
  }

  return true;
}


/**
 * Runs the whole generation pipeline for one already-resolved website type.
 *
 * `input`:
 *   - body:                 req.body (already JSON-parsed, or multer's text
 *                           fields for a multipart request)
 *   - isMultipart:          whether the request was multipart/form-data
 *                           (non-file values then travel as a JSON string
 *                           under body.payload)
 *   - files:                req.files (multer, memory storage) or []
 *   - rejectedImageFields:  req.hcRejectedImageFields (mimetype-rejected
 *                           uploads recorded by handleImageUpload) or []
 *
 * Returns either
 *   { ok: false, status, body }   -- an HTTP status + JSON error body,
 *                                    exactly as the public route always sent
 *   { ok: true, html, aiOutputValues, rawFieldValues }
 *       html            the rendered page
 *       aiOutputValues  the AI's raw parsed JSON, or null when AI wasn't used
 *       rawFieldValues  the submitted values in the SAME shape the public
 *                       checkout later carries as raw_field_values: strings
 *                       (arrays for checkboxes), with '' for image fields --
 *                       a base64 data URI has no sensible use as a slug
 *                       segment or inside an email body.
 */
async function generateSite(websiteType, input) {
  const pool = getPool();
  const body = input.body || {};
  const isMultipart = Boolean(input.isMultipart);
  const files = input.files || [];
  const rejectedImageFields = input.rejectedImageFields || [];
  const slug = websiteType.slug;

  const fieldsResult = await pool.query(
    'SELECT * FROM template_fields WHERE website_type_id = $1 ORDER BY display_order ASC, id ASC',
    [websiteType.id]
  );
  const fields = fieldsResult.rows;

  // v1.2.6 (image field type): a request carrying at least one image field
  // arrives as multipart/form-data (see public/site.js) — the non-file
  // values travel as a single JSON string under a "payload" field, in
  // EXACTLY the same shape a plain JSON body would use directly, so the
  // same schema below validates either path unchanged. A website type with
  // no image fields is untouched — express.json() already parsed req.body
  // directly here, exactly as before this feature existed.
  let bodyToValidate = body;
  if (isMultipart) {
    if (typeof body.payload !== 'string') {
      return { ok: false, status: 400, body: { error: 'Invalid request body' } };
    }
    try {
      bodyToValidate = JSON.parse(body.payload);
    } catch (err) {
      return { ok: false, status: 400, body: { error: 'Invalid request body' } };
    }
  }

  const parsed = generateBodySchema.safeParse(bodyToValidate);
  if (!parsed.success) {
    return { ok: false, status: 400, body: { error: 'Invalid request body' } };
  }
  const submitted = parsed.data;

  // Uploaded image files, keyed by field_key — multer's `fieldname` is
  // whatever name the client's FormData used, which public/site.js sets to
  // the field's own key (the same convention every other field type
  // already uses for its JSON key).
  const filesByFieldKey = {};
  for (const file of files) {
    filesByFieldKey[file.fieldname] = file;
  }

  // ---- required-field presence + per-type shape validation — depends on
  // THIS website type's fields, which is runtime DB state, not something
  // a static schema can express ----
  const missingFields = [];
  const invalidFields = [];
  // field_key -> base64 data URI, populated below for every 'image' field
  // that had a file uploaded AND successfully processed — merged into
  // rawFlatValues further down exactly like any other field's value.
  const processedImageValues = {};

  if (!EMAIL_RE.test(submitted.client_email)) {
    // zod's .email() already validated this, but the existing stricter
    // house regex is kept as a belt-and-suspenders check on the exact
    // shape the rest of the system (and the AI prompt) expects.
    missingFields.push('client_email');
  }

  // Read once per request, fresh from the same 60s-cache-with-immediate-
  // invalidation helper every other admin-editable Site Setting already
  // uses (see lib/siteSettings.js) — never cached at module load, never
  // hardcoded, and a change an admin saves is picked up within that same
  // window every other setting already lives with.
  const siteSettings = await getSiteSettings();

  for (const f of fields) {
    if (FILE_UPLOAD_FIELD_TYPES.includes(f.field_type)) {
      if (rejectedImageFields.includes(f.field_key)) {
        // Uploaded, but rejected outright by imageUpload's mimetype
        // allow-list above (SVG, or any other non-image file) — "invalid",
        // not "missing", so the visitor sees a clear reason.
        invalidFields.push(f.field_key);
        continue;
      }
      const file = filesByFieldKey[f.field_key];
      if (!file) {
        if (f.is_required) missingFields.push(f.field_key);
        continue;
      }
      try {
        processedImageValues[f.field_key] = await processUploadedImage(file.buffer, siteSettings.image_compression_quality);
      } catch (err) {
        // Passed the mimetype allow-list but sharp couldn't actually
        // decode it (corrupt data, or a spoofed mimetype on non-image
        // bytes) — same "invalid, not missing" bucket as above.
        console.error(`[BUILD] Image processing failed for field "${f.field_key}" on "${slug}":`, err.message);
        invalidFields.push(f.field_key);
      }
      continue;
    }

    const val = submitted[f.field_key];
    const present = isValuePresent(f.field_type, val);

    if (!present) {
      if (f.is_required) missingFields.push(f.field_key);
      continue;
    }
    if (!isValidFieldValue(f, val)) {
      invalidFields.push(f.field_key);
    }
  }

  if (missingFields.length > 0 || invalidFields.length > 0) {
    return {
      ok: false,
      status: 400,
      body: { error: 'Missing or invalid fields', missingFields, invalidFields }
    };
  }

  const templateResult = await pool.query(
    'SELECT * FROM templates WHERE website_type_id = $1 AND is_active = true LIMIT 1',
    [websiteType.id]
  );
  if (templateResult.rowCount === 0) {
    return { ok: false, status: 503, body: { error: 'This website type has no active template yet' } };
  }
  const templateHtml = templateResult.rows[0].html_content;

  // Raw submitted values, split into a flat map (every field, joined with
  // ", " for checkboxes so {{field_key}} has a sensible readable default)
  // and an array map (checkboxes only, for {{#each field_key}} — the same
  // array-of-strings shape v1.0.6's loop syntax already handles, just fed
  // from a raw form field instead of an AI output field this time). Both
  // maps get the SAME key for a checkboxes field, on purpose — see
  // lib/template.js's substitutePlaceholders, which expands loops first
  // (consuming arrayValues) before the flat pass runs (consuming values),
  // so a template can use either syntax for the same field without
  // conflict.
  const rawFlatValues = {};
  const rawArrayValues = {};
  // v1.2.7: the deploy-time view of the submitted values -- what the public
  // checkout carries as raw_field_values (see this function's doc comment).
  // Identical to rawFlatValues/rawArrayValues except image fields are ''
  // rather than a base64 data URI.
  const rawDeployValues = {};
  for (const f of fields) {
    if (FILE_UPLOAD_FIELD_TYPES.includes(f.field_type)) {
      // The processed base64 data URI substitutes into the template's
      // {{field_key}} exactly like any other field's value (see
      // lib/template.js's substitutePlaceholders) -- '' for an optional
      // field with nothing uploaded, same as any other empty optional
      // field. This value is only ever used HERE, to build the rendered
      // `html` returned below -- it is a completely separate object from
      // the raw_field_values checkout later submits (see routes/public.js
      // and public/site.js's own draft-building logic), which never
      // carries an image field's real value at all: a full data URI has no
      // sensible use as a URL deploy-slug segment or as plain text inside
      // a "site is ready" email body, and by the time checkout happens the
      // image is already fully baked into this `html`.
      rawFlatValues[f.field_key] = processedImageValues[f.field_key] || '';
      rawDeployValues[f.field_key] = '';
      continue;
    }
    const val = submitted[f.field_key];
    if (f.field_type === 'checkboxes') {
      const arr = Array.isArray(val) ? val : [];
      rawArrayValues[f.field_key] = arr;
      rawFlatValues[f.field_key] = arr.join(', ');
      rawDeployValues[f.field_key] = arr;
    } else {
      rawFlatValues[f.field_key] = val;
      rawDeployValues[f.field_key] = val;
    }
  }

  // ---- AI disabled: substitute raw values straight into the template.
  // No AI provider is looked up, no AI client is ever instantiated or
  // called — this whole branch never touches lib/ai-provider.js. ----
  if (!websiteType.ai_enabled) {
    // v1.1.5 Part A: external-link post-processing applied here (and
    // again in lib/finalizeDeployment.js right before deployment — see
    // lib/externalLinks.js's own comment for why both places) so the
    // interactive preview's now-real navigation doesn't navigate the
    // sandboxed iframe itself away with no way back.
    const html = finishRenderedHtml(substitutePlaceholders(templateHtml, rawFlatValues, rawArrayValues));
    return { ok: true, html, aiOutputValues: null, rawFieldValues: rawDeployValues };
  }

  // ---- AI enabled ----
  const outputFieldsResult = await pool.query(
    'SELECT * FROM ai_output_fields WHERE website_type_id = $1 ORDER BY display_order ASC, id ASC',
    [websiteType.id]
  );
  const outputFields = outputFieldsResult.rows;

  if (outputFields.length === 0) {
    // ai_enabled with nothing configured to generate — there's no
    // structured output to request, so there's nothing useful an AI call
    // could add. Fall through to the same raw-substitution behavior as
    // the disabled path rather than spending a token budget on an
    // effectively-empty request.
    console.warn(`[BUILD] Website type "${slug}" has AI enabled but no output fields configured — skipping AI call.`);
    const html = finishRenderedHtml(substitutePlaceholders(templateHtml, rawFlatValues, rawArrayValues));
    return { ok: true, html, aiOutputValues: null, rawFieldValues: rawDeployValues };
  }

  const providerConfig = await getActiveProviderConfig();
  if (!providerConfig || !providerConfig.selectedModel) {
    return { ok: false, status: 503, body: { error: 'Content generation temporarily unavailable, please try again shortly' } };
  }

  // ---- prompt construction ----
  // System/user prompts come from the admin's own per-type configuration
  // (website_types.ai_system_prompt / ai_user_prompt_template), with raw
  // field tokens ({{field_key}}) substituted via substitutePlainText —
  // deliberately NOT substitutePlaceholders, since this text is going into
  // an LLM prompt, not markup, and HTML-escaping it would inject literal
  // "&amp;"-style noise into the prompt instead of protecting anything.
  // Uses rawFlatValues (the joined-string form of checkboxes) since a
  // prompt is plain text, not a template with loop syntax.
  const outputSchema = buildOutputSchema(outputFields);
  const schemaInstructions = `Return ONLY a single JSON object, no preamble, no markdown code fences, no commentary — just the JSON object itself. It must conform EXACTLY to this JSON Schema (every listed key required, no extra keys):

${JSON.stringify(outputSchema)}`;

  const systemPrompt = `${substitutePlainText(websiteType.ai_system_prompt || '', rawFlatValues)}\n\n${schemaInstructions}`;
  const userPrompt = substitutePlainText(websiteType.ai_user_prompt_template || '', rawFlatValues);

  let parsedOutput = null;
  const attemptErrors = [];

  // Fall through the provider's keys in priority order on any failure —
  // bad key (401), provider-side rate limit (429), provider outage (5xx),
  // network failure, or a response that doesn't parse as the expected JSON
  // shape all count as "try the next key". Reuses the exact same
  // getActiveProviderConfig() + fetch(.../chat/completions) calling
  // convention as before — no second AI client, this is the only place in
  // the app that talks to an AI provider.
  // Daily cost cap (lib/aiQuota.js). Counted once per generation, not per key tried.
  await reserveAiCall({ notifyAdmin: (p) => require('./notifications').notifyAdminAlert({ event: 'ai_quota', ...p }) });

  for (const key of providerConfig.keys) {
    try {
      const response = await timedFetch(`${providerConfig.baseUrl.replace(/\/+$/, '')}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${key}`
        },
        body: JSON.stringify({
          model: providerConfig.selectedModel,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt }
          ],
          temperature: 0.7
        })
      }, { timeoutMs: AI_TIMEOUT_MS, label: 'The AI provider' });

      if (!response.ok) {
        attemptErrors.push(`HTTP ${response.status}`);
        continue;
      }

      const data = await response.json();
      const rawContent = data.choices && data.choices[0] && data.choices[0].message
        ? data.choices[0].message.content
        : null;

      if (!rawContent) {
        attemptErrors.push('empty response');
        continue;
      }

      let candidate;
      try {
        candidate = JSON.parse(rawContent);
      } catch (err) {
        attemptErrors.push('non-JSON response');
        continue;
      }

      if (!validateAiOutput(candidate, outputFields)) {
        attemptErrors.push('response missing expected keys or wrong shape');
        continue;
      }

      parsedOutput = candidate;
      break;
    } catch (err) {
      attemptErrors.push(err.message);
    }
  }

  // Fail LOUDLY if every key failed — never silently fall back to raw,
  // unedited field values. Raw input wasn't written as public-facing copy;
  // silently substituting it would produce a worse result than the client
  // expects, with no indication anything went wrong.
  if (!parsedOutput) {
    console.error(`[BUILD] All provider keys failed for slug "${slug}":`, attemptErrors);
    return { ok: false, status: 503, body: { error: 'Content generation temporarily unavailable, please try again shortly' } };
  }

  // ---- split AI output into flat vs array-shaped, merge with raw values ----
  // Final variables object = a shallow merge of the raw submitted values
  // (rawFlatValues/rawArrayValues, which already include any checkboxes
  // fields split both ways — see above) and the AI's own outputs, split
  // the same way. In an unexpected key collision (shouldn't happen —
  // output_key is validated against field_key at save time in
  // routes/adminWebsiteTypes.js, specifically to prevent this), the AI's
  // value wins: it's spread in AFTER the raw values.
  const flatValues = { ...rawFlatValues };
  const arrayValues = { ...rawArrayValues };

  for (const f of outputFields) {
    if (f.output_type === 'array_of_strings' || f.output_type === 'array_of_objects') {
      arrayValues[f.output_key] = parsedOutput[f.output_key];
    } else {
      flatValues[f.output_key] = parsedOutput[f.output_key];
    }
  }

  // ---- substitute into the template ----
  // Every value is HTML-escaped inside substitutePlaceholders — these are
  // content values being dropped into an existing template shell, not
  // markup, regardless of how much the AI provider is trusted.
  const html = finishRenderedHtml(substitutePlaceholders(templateHtml, flatValues, arrayValues));

  // v1.0.9: also hand back the AI's raw parsed JSON output (unescaped,
  // exactly as validated above) alongside the rendered html. This call is
  // the only point in the whole pipeline where the AI's output actually
  // exists — by the time finalizeDeployment.js runs (at payment
  // verification, potentially long after this request), it's gone unless
  // the client carries it through checkout the same way raw_field_values
  // already does (v1.0.8). See public/site.js and routes/public.js.
  return { ok: true, html, aiOutputValues: parsedOutput, rawFieldValues: rawDeployValues };
}

module.exports = { generateSite, handleImageUpload, generateBodySchema, isValuePresent, isValidFieldValue, buildOutputSchema, validateAiOutput };

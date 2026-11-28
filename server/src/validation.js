'use strict';

const Joi = require('joi');

const MAX_PASSWORD_BYTES = 72; // bcrypt ignores bytes beyond 72, so longer passwords are refused.

const email = Joi.string().trim().lowercase().email({ tlds: false }).max(254).required();
const password = Joi.string()
  .min(8)
  .custom((value, helpers) =>
    Buffer.byteLength(value, 'utf8') > MAX_PASSWORD_BYTES ? helpers.error('password.bytes') : value
  )
  .messages({ 'password.bytes': 'password must be at most 72 bytes' })
  .required();

/**
 * Message text is plain text and is kept exactly as submitted: no trimming, escaping or stripping.
 * Limits: 1 to maxChars Unicode characters, not only whitespace, no NUL character.
 */
function messageText(maxChars) {
  return Joi.string()
    .custom((value, helpers) => {
      if (value.includes('\u0000')) return helpers.error('text.nul');
      // Unpaired surrogates cannot be stored as UTF-8 and would be silently replaced.
      if (!value.isWellFormed()) return helpers.error('text.encoding');
      if (!/[^ \t\r\n]/.test(value)) return helpers.error('text.blank');
      if ([...value].length > maxChars) return helpers.error('text.long', { maxChars });
      return value;
    })
    .messages({
      'text.nul': 'text must not contain NUL characters',
      'text.encoding': 'text must be valid Unicode',
      'text.blank': 'text must not be empty or only whitespace',
      'text.long': 'text must be at most {#maxChars} characters',
    })
    .required();
}

const uuid = Joi.string().guid({ version: ['uuidv4', 'uuidv5', 'uuidv7'] });

function schemas(config) {
  return {
    register: Joi.object({ email, password }),
    login: Joi.object({ email, password: Joi.string().min(1).max(1024).required() }),
    refresh: Joi.object({ refreshToken: Joi.string().min(16).max(256).required() }),
    logout: Joi.object({ refreshToken: Joi.string().min(16).max(256) }),
    createRequest: Joi.object({ email }),
    listRequests: Joi.object({ direction: Joi.string().valid('incoming', 'outgoing').required() }),
    sendMessage: Joi.object({ client_message_id: uuid.required(), text: messageText(config.messageMaxChars) }),
    listMessages: Joi.object({
      after_seq: Joi.number().integer().min(0),
      before_seq: Joi.number().integer().min(1),
      limit: Joi.number().integer().min(1).max(200).default(50),
    }).oxor('after_seq', 'before_seq'),
    idParam: Joi.object({ id: uuid.required() }),
    userIdParam: Joi.object({ userId: uuid.required() }),
  };
}

/** Express middleware: validates req[part] and stores the normalized value in req.valid[part]. */
function validate(schema, part = 'body') {
  return (req, res, next) => {
    const { value, error } = schema.validate(req[part] || {}, { abortEarly: false, stripUnknown: true, convert: true });
    if (error) {
      return res.status(400).json({
        ok: false,
        error: 'invalid_request',
        details: error.details.map((d) => ({ field: d.path.join('.'), message: d.message })),
      });
    }
    req.valid = req.valid || {};
    req.valid[part] = value;
    return next();
  };
}

module.exports = { schemas, validate, MAX_PASSWORD_BYTES };

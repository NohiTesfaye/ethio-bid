const { body, param, query, validationResult } = require('express-validator');

// ---------------------------------------------------------------
// Ethiopian mobile numbers
// Ethio Telecom: 09XXXXXXXX   Safaricom Ethiopia: 07XXXXXXXX
// Accepts: 0911223344, 911223344, +251911223344, 251911223344, 00251911223344
// Always normalizes to the 10-digit local form: 0911223344
// ---------------------------------------------------------------
const ETH_MOBILE_REGEX = /^0[79]\d{8}$/;
const ETH_MOBILE_MESSAGE = 'Invalid Ethiopian mobile number (e.g. 0911223344 or 0711223344)';

const normalizeEthMobile = (value) => {
  if (typeof value !== 'string') return value;
  let v = value.replace(/[\s\-()]/g, '');
  if (v.startsWith('+251')) v = '0' + v.slice(4);
  else if (v.startsWith('00251')) v = '0' + v.slice(5);
  else if (v.startsWith('251') && v.length === 12) v = '0' + v.slice(3);
  else if (/^[79]\d{8}$/.test(v)) v = '0' + v;
  return v;
};

// Names: any language letters, spaces, apostrophes, dots, hyphens
const NAME_REGEX = /^[\p{L}\p{M}\s'.-]+$/u;

// ---------------------------------------------------------------
// Item (listing) constants
// ---------------------------------------------------------------
const ITEM_STATUSES = ['pending_review', 'active', 'ended', 'sold', 'rejected', 'cancelled'];
const ITEM_CONDITIONS = ['new', 'used', 'refurbished'];
const MAX_MONEY = 100000000000; // ETB 100 billion, well inside numeric(14,2)

const isHttpUrl = (value) => {
  try {
    const u = new URL(value);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch (e) {
    return false;
  }
};

// Middleware to check validation results
const validate = (req, res, next) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({
      success: false,
      message: 'Validation failed',
      errors: errors.array().map(err => ({
        field: err.path,
        message: err.msg
      }))
    });
  }
  next();
};

// Reusable rules for item fields (used by create and update)
const imageUrlRule = () =>
  body('imageUrl')
    .optional()
    .custom((v) => v === null || v === '' || (typeof v === 'string' && v.length <= 1000 && isHttpUrl(v)))
    .withMessage('Cover image must be a valid http(s) URL');

const imagesRule = () =>
  body('images')
    .optional()
    .isArray({ max: 10 }).withMessage('Images must be a list of at most 10 URLs')
    .bail()
    .custom((arr) => arr.every((u) => typeof u === 'string' && u.length <= 1000 && isHttpUrl(u)))
    .withMessage('Every image must be a valid http(s) URL');

const attributesRule = () =>
  body('attributes')
    .optional()
    .custom((v) => {
      if (v === null || typeof v !== 'object' || Array.isArray(v)) {
        throw new Error('Attributes must be an object, e.g. {"ram_gb": 8}');
      }
      if (Object.keys(v).length > 30) {
        throw new Error('Attributes can have at most 30 fields');
      }
      if (JSON.stringify(v).length > 5000) {
        throw new Error('Attributes are too large');
      }
      return true;
    });

// User registration validation
const validateUserRegistration = [
  body('firstName')
    .trim()
    .notEmpty().withMessage('First name is required')
    .isLength({ min: 2, max: 100 }).withMessage('First name must be 2-100 characters')
    .matches(NAME_REGEX).withMessage('First name can only contain letters'),

  body('lastName')
    .trim()
    .notEmpty().withMessage('Last name is required')
    .isLength({ min: 2, max: 100 }).withMessage('Last name must be 2-100 characters')
    .matches(NAME_REGEX).withMessage('Last name can only contain letters'),

  body('mobile')
    .trim()
    .notEmpty().withMessage('Mobile number is required')
    .customSanitizer(normalizeEthMobile)
    .matches(ETH_MOBILE_REGEX).withMessage(ETH_MOBILE_MESSAGE),

  body('password')
    .notEmpty().withMessage('Password is required')
    .isLength({ min: 6 }).withMessage('Password must be at least 6 characters'),

  validate
];

// User login validation
const validateUserLogin = [
  body('mobile')
    .trim()
    .notEmpty().withMessage('Mobile number is required')
    .customSanitizer(normalizeEthMobile)
    .matches(ETH_MOBILE_REGEX).withMessage(ETH_MOBILE_MESSAGE),

  body('password')
    .notEmpty().withMessage('Password is required'),

  validate
];

// Admin login validation
const validateAdminLogin = [
  body('username')
    .trim()
    .notEmpty().withMessage('Username is required')
    .isLength({ min: 3, max: 50 }).withMessage('Username must be 3-50 characters'),

  body('password')
    .notEmpty().withMessage('Password is required'),

  validate
];

// Item creation validation (admin)
const validateItemCreation = [
  body('title')
    .trim()
    .notEmpty().withMessage('Title is required')
    .isLength({ min: 3, max: 200 }).withMessage('Title must be 3-200 characters'),

  body('brand')
    .optional({ nullable: true })
    .trim()
    .isLength({ max: 200 }).withMessage('Brand must be at most 200 characters'),

  body('categoryId')
    .notEmpty().withMessage('Category is required')
    .isInt({ min: 1 }).withMessage('Invalid category')
    .toInt(),

  body('description')
    .optional({ nullable: true })
    .trim()
    .isLength({ max: 5000 }).withMessage('Description must be at most 5000 characters'),

  body('condition')
    .optional()
    .isIn(ITEM_CONDITIONS).withMessage('Condition must be new, used or refurbished'),

  body('basePrice')
    .notEmpty().withMessage('Starting price is required')
    .isFloat({ min: 1, max: MAX_MONEY }).withMessage('Starting price must be at least ETB 1')
    .toFloat(),

  body('minIncrement')
    .optional()
    .isFloat({ min: 1, max: MAX_MONEY }).withMessage('Minimum increment must be at least ETB 1')
    .toFloat(),

  body('location')
    .optional({ nullable: true })
    .trim()
    .isLength({ max: 100 }).withMessage('Location must be at most 100 characters'),

  imageUrlRule(),
  imagesRule(),
  attributesRule(),

  body('startAt')
    .notEmpty().withMessage('Start time is required')
    .isISO8601().withMessage('Invalid start time'),

  body('endAt')
    .notEmpty().withMessage('End time is required')
    .isISO8601().withMessage('Invalid end time')
    .custom((value, { req }) => {
      if (new Date(value) <= new Date(req.body.startAt)) {
        throw new Error('End time must be after start time');
      }
      if (new Date(value) <= new Date()) {
        throw new Error('End time must be in the future');
      }
      return true;
    }),

  validate
];

// Item update validation (admin) - every field optional
const validateItemUpdate = [
  param('id')
    .isInt({ min: 1 }).withMessage('Invalid item ID')
    .toInt(),

  body('title')
    .optional()
    .trim()
    .isLength({ min: 3, max: 200 }).withMessage('Title must be 3-200 characters'),

  body('brand')
    .optional({ nullable: true })
    .trim()
    .isLength({ max: 200 }).withMessage('Brand must be at most 200 characters'),

  body('categoryId')
    .optional()
    .isInt({ min: 1 }).withMessage('Invalid category')
    .toInt(),

  body('description')
    .optional({ nullable: true })
    .trim()
    .isLength({ max: 5000 }).withMessage('Description must be at most 5000 characters'),

  body('condition')
    .optional()
    .isIn(ITEM_CONDITIONS).withMessage('Condition must be new, used or refurbished'),

  body('basePrice')
    .optional()
    .isFloat({ min: 1, max: MAX_MONEY }).withMessage('Starting price must be at least ETB 1')
    .toFloat(),

  body('minIncrement')
    .optional()
    .isFloat({ min: 1, max: MAX_MONEY }).withMessage('Minimum increment must be at least ETB 1')
    .toFloat(),

  body('location')
    .optional({ nullable: true })
    .trim()
    .isLength({ max: 100 }).withMessage('Location must be at most 100 characters'),

  imageUrlRule(),
  imagesRule(),
  attributesRule(),

  body('startAt')
    .optional()
    .isISO8601().withMessage('Invalid start time'),

  body('endAt')
    .optional()
    .isISO8601().withMessage('Invalid end time'),

  body('status')
    .optional()
    .isIn(ITEM_STATUSES).withMessage('Invalid status'),

  validate
];

// ID parameter validation
const validateIdParam = [
  param('id')
    .isInt({ min: 1 }).withMessage('Invalid ID')
    .toInt(),
  validate
];

// Mobile query validation
const validateMobileQuery = [
  query('mobile')
    .trim()
    .notEmpty().withMessage('Mobile number is required')
    .customSanitizer(normalizeEthMobile)
    .matches(ETH_MOBILE_REGEX).withMessage(ETH_MOBILE_MESSAGE),
  validate
];

module.exports = {
  validate,
  normalizeEthMobile,
  ETH_MOBILE_REGEX,
  ITEM_STATUSES,
  ITEM_CONDITIONS,
  validateUserRegistration,
  validateUserLogin,
  validateAdminLogin,
  validateItemCreation,
  validateItemUpdate,
  validateIdParam,
  validateMobileQuery
};
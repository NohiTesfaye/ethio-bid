const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcrypt');
const { query, transaction } = require('../config/database');
const { authenticateUser, optionalAuth } = require('../middleware/auth');
const {
  validateIdParam,
  normalizeEthMobile,
  ETH_MOBILE_REGEX
} = require('../middleware/validation');

const MAX_MONEY = 100000000000;

// Format money for messages: ETB 12,500
const etb = (amount) => `ETB ${Number(amount).toLocaleString('en-US')}`;

// Business-rule error thrown inside the bid transaction (rolls back, returns status + message)
class BidError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// upcoming | live | ended, from the item's own window
const auctionState = (startAt, endAt, now = new Date()) => {
  if (now < new Date(startAt)) return 'upcoming';
  if (now > new Date(endAt)) return 'ended';
  return 'live';
};

// Cover image first, then the gallery, no duplicates
const imagesOf = (row) => {
  const list = Array.isArray(row.images) ? [...row.images] : [];
  if (row.image_url && !list.includes(row.image_url)) list.unshift(row.image_url);
  return list;
};

// ---------------------------------------------------------------
// Categories (public)  - MUST be before /:id
// ---------------------------------------------------------------
router.get('/categories', async (req, res) => {
  try {
    const result = await query(
      `SELECT c.id, c.name, c.slug,
              COUNT(i.id) FILTER (WHERE i.status = 'active' AND i.end_at > NOW()) AS open_items
         FROM categories c
         LEFT JOIN items i ON i.category_id = c.id
        WHERE c.is_active = TRUE
        GROUP BY c.id
        ORDER BY c.sort_order, c.id`
    );

    res.status(200).json({
      success: true,
      data: {
        categories: result.rows.map((c) => ({
          id: c.id,
          name: c.name,
          slug: c.slug,
          openItems: parseInt(c.open_items, 10)
        }))
      }
    });
  } catch (error) {
    console.error('Get categories error:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch categories' });
  }
});

// ---------------------------------------------------------------
// My bids (logged-in user)  - MUST be before /:id
// ---------------------------------------------------------------
router.get('/my-bids', authenticateUser, async (req, res) => {
  try {
    const result = await query(
      `SELECT b.id, b.bid_amount, b.bid_time,
              i.id AS item_id, i.title, i.brand, i.image_url, i.start_at, i.end_at, i.status,
              c.name AS category_name,
              r.rank,
              (SELECT COALESCE(MAX(b2.bid_amount), i.base_price)
                 FROM bids b2 WHERE b2.item_id = i.id AND b2.status = 'active') AS current_highest_bid
         FROM bids b
         JOIN items i ON b.item_id = i.id
         JOIN categories c ON c.id = i.category_id
         LEFT JOIN user_bid_rankings r ON b.id = r.bid_id
        WHERE b.user_id = $1 AND b.status = 'active'
        ORDER BY b.bid_time DESC`,
      [req.user.id]
    );

    const bids = result.rows.map((b) => ({
      id: b.id,
      bidAmount: parseFloat(b.bid_amount),
      bidTime: b.bid_time,
      rank: b.rank ? parseInt(b.rank, 10) : null,
      currentHighestBid: parseFloat(b.current_highest_bid),
      item: {
        id: b.item_id,
        title: b.title,
        brand: b.brand,
        category: b.category_name,
        imageUrl: b.image_url,
        endAt: b.end_at,
        state: auctionState(b.start_at, b.end_at),
        status: b.status
      }
    }));

    res.status(200).json({ success: true, data: { bids } });
  } catch (error) {
    console.error('Get my bids error:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch your bids' });
  }
});

// ---------------------------------------------------------------
// List items (public)
//   ?category=mobile-phones   category slug
//   ?q=samsung                search title / brand
//   ?state=open|live|upcoming|ended   (default: open = live + upcoming)
//   ?limit=24&offset=0
// ---------------------------------------------------------------
router.get('/', async (req, res) => {
  try {
    const { category, q } = req.query;
    const state = ['open', 'live', 'upcoming', 'ended'].includes(req.query.state)
      ? req.query.state
      : 'open';
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 24, 1), 100);
    const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);

    const where = [`i.status = 'active'`];
    const params = [];

    if (category) {
      params.push(String(category));
      where.push(`c.slug = $${params.length}`);
    }

    if (q && String(q).trim()) {
      const escaped = String(q).trim().slice(0, 100).replace(/[\\%_]/g, '\\$&');
      params.push(`%${escaped}%`);
      where.push(`(i.title ILIKE $${params.length} OR i.brand ILIKE $${params.length})`);
    }

    if (state === 'open') where.push('i.end_at > NOW()');
    if (state === 'live') where.push('i.start_at <= NOW() AND i.end_at > NOW()');
    if (state === 'upcoming') where.push('i.start_at > NOW()');
    if (state === 'ended') where.push('i.end_at <= NOW()');

    const orderBy = state === 'ended' ? 'i.end_at DESC' : 'i.end_at ASC';

    params.push(limit, offset);
    const result = await query(
      `SELECT i.id, i.title, i.brand, i.image_url, i.images, i.condition, i.location,
              i.base_price, i.min_increment, i.start_at, i.end_at,
              c.id AS category_id, c.name AS category_name, c.slug AS category_slug,
              COALESCE(MAX(b.bid_amount), i.base_price) AS current_price,
              COUNT(b.id) AS total_bids,
              COUNT(DISTINCT b.user_id) AS total_bidders,
              COUNT(*) OVER() AS total_count
         FROM items i
         JOIN categories c ON c.id = i.category_id
         LEFT JOIN bids b ON b.item_id = i.id AND b.status = 'active'
        WHERE ${where.join(' AND ')}
        GROUP BY i.id, c.id
        ORDER BY ${orderBy}
        LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );

    const items = result.rows.map((i) => ({
      id: i.id,
      title: i.title,
      brand: i.brand,
      category: { id: i.category_id, name: i.category_name, slug: i.category_slug },
      condition: i.condition,
      location: i.location,
      imageUrl: imagesOf(i)[0] || null,
      basePrice: parseFloat(i.base_price),
      currentPrice: parseFloat(i.current_price),
      minIncrement: parseFloat(i.min_increment),
      totalBids: parseInt(i.total_bids, 10),
      totalBidders: parseInt(i.total_bidders, 10),
      startAt: i.start_at,
      endAt: i.end_at,
      state: auctionState(i.start_at, i.end_at)
    }));

    res.status(200).json({
      success: true,
      data: {
        items,
        total: result.rows.length > 0 ? parseInt(result.rows[0].total_count, 10) : 0,
        limit,
        offset,
        serverTime: new Date().toISOString()
      }
    });
  } catch (error) {
    console.error('Get items error:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch items' });
  }
});

// ---------------------------------------------------------------
// Place bid - logged-in users, or guests (name + mobile) -- race-safe
// ---------------------------------------------------------------
router.post('/bid', async (req, res) => {
  try {
    const { name } = req.body;

    // ---- 1. Validate and normalize inputs ----
    const itemId = parseInt(req.body.itemId, 10);
    let bidAmount = parseFloat(req.body.bidAmount);

    if (!Number.isInteger(itemId) || itemId < 1) {
      return res.status(400).json({ success: false, message: 'Invalid item ID' });
    }

    if (!Number.isFinite(bidAmount) || bidAmount <= 0 || bidAmount > MAX_MONEY) {
      return res.status(400).json({
        success: false,
        message: 'Bid amount must be a valid number greater than 0'
      });
    }
    bidAmount = Math.round(bidAmount * 100) / 100;

    const mobile = req.body.mobile
      ? normalizeEthMobile(String(req.body.mobile).trim())
      : undefined;

    // ---- 2. Work out WHO is bidding (before the transaction) ----
    let user = null;   // logged-in user
    let guest = null;  // brand-new guest account (created inside the transaction)

    const authHeader = req.headers.authorization;
    const authToken = authHeader?.split(' ')[1];

    if (authToken && authToken !== 'null' && authToken !== 'undefined') {
      let decoded;
      try {
        decoded = jwt.verify(authToken, process.env.JWT_SECRET);
      } catch (error) {
        return res.status(401).json({ success: false, message: 'Invalid or expired token' });
      }

      if (decoded.type !== 'user') {
        return res.status(403).json({ success: false, message: 'Invalid token type' });
      }

      const userResult = await query('SELECT * FROM users WHERE id = $1', [decoded.userId]);
      if (userResult.rows.length === 0) {
        return res.status(401).json({ success: false, message: 'User not found' });
      }
      user = userResult.rows[0];
    } else if (name && mobile) {
      if (String(name).trim().length < 3) {
        return res.status(400).json({
          success: false,
          message: 'Name must be at least 3 characters'
        });
      }

      if (!ETH_MOBILE_REGEX.test(mobile)) {
        return res.status(400).json({
          success: false,
          message: 'Invalid Ethiopian mobile number (e.g. 0911223344 or 0711223344)'
        });
      }

      const existingUserResult = await query('SELECT id FROM users WHERE mobile = $1', [mobile]);
      if (existingUserResult.rows.length > 0) {
        // SECURITY: never hand out a login token just because someone typed a
        // registered phone number. The owner must log in.
        return res.status(409).json({
          success: false,
          message: 'This mobile number is already registered. Please log in to place your bid.'
        });
      }

      const nameParts = String(name).trim().split(/\s+/);
      const firstName = nameParts[0];
      const lastName = nameParts.slice(1).join(' ') || firstName;

      // SECURITY: random unguessable password (NOT the phone number).
      // Hash outside the transaction so slow bcrypt doesn't hold a lock.
      const randomPassword = crypto.randomBytes(32).toString('hex');
      const passwordHash = await bcrypt.hash(randomPassword, 10);

      guest = { firstName, lastName, mobile, passwordHash };
    } else {
      return res.status(401).json({
        success: false,
        message: 'Please log in, or provide your name and mobile number, to place a bid.'
      });
    }

    // ---- 3. Everything below happens atomically ----
    const outcome = await transaction(async (client) => {
      // Lock this item row. Other bids on the SAME item wait here until we commit,
      // then see our result. Bids on different items don't block each other.
      const itemResult = await client.query(
        `SELECT i.*, NOW() AS db_now FROM items i WHERE i.id = $1 FOR UPDATE`,
        [itemId]
      );

      if (itemResult.rows.length === 0 || itemResult.rows[0].status !== 'active') {
        throw new BidError(404, 'Item not found or not open for bidding');
      }

      const item = itemResult.rows[0];
      const now = new Date(item.db_now); // database clock = single source of truth

      if (now < new Date(item.start_at)) {
        throw new BidError(400, 'This auction has not started yet');
      }
      if (now > new Date(item.end_at)) {
        throw new BidError(400, 'This auction has ended');
      }

      // Sellers can't bid on their own listing (shill bidding)
      if (user && item.seller_id && item.seller_id === user.id) {
        throw new BidError(403, 'You cannot bid on your own listing');
      }

      const highestBidResult = await client.query(
        `SELECT MAX(bid_amount) AS highest_bid FROM bids
          WHERE item_id = $1 AND status = 'active'`,
        [itemId]
      );

      const highestBid = highestBidResult.rows[0].highest_bid;
      const basePrice = parseFloat(item.base_price);
      const increment = parseFloat(item.min_increment);

      if (highestBid === null) {
        if (bidAmount < basePrice) {
          throw new BidError(400, `Your bid must be at least the starting price of ${etb(basePrice)}`);
        }
      } else {
        const minAllowed = parseFloat(highestBid) + increment;
        if (bidAmount < minAllowed) {
          throw new BidError(
            400,
            `Your bid must be at least ${etb(minAllowed)} (current highest ${etb(highestBid)} + minimum increment ${etb(increment)})`
          );
        }
      }

      // Bid is valid. Create the guest account now (so a rejected bid leaves no orphan user).
      let bidder = user;
      let token = null;

      if (guest) {
        try {
          const newUserResult = await client.query(
            `INSERT INTO users (first_name, last_name, mobile, password_hash)
             VALUES ($1, $2, $3, $4)
             RETURNING *`,
            [guest.firstName, guest.lastName, guest.mobile, guest.passwordHash]
          );
          bidder = newUserResult.rows[0];
        } catch (err) {
          if (err.code === '23505') {
            throw new BidError(
              409,
              'This mobile number is already registered. Please log in to place your bid.'
            );
          }
          throw err;
        }

        token = jwt.sign(
          { userId: bidder.id, mobile: bidder.mobile, type: 'user' },
          process.env.JWT_SECRET,
          { expiresIn: '7d' }
        );
      }

      // Insert or update this user's bid on this item
      const existingBidResult = await client.query(
        `SELECT id FROM bids WHERE item_id = $1 AND user_id = $2 AND status = 'active'`,
        [itemId, bidder.id]
      );

      const isUpdate = existingBidResult.rows.length > 0;
      let bid;

      if (isUpdate) {
        const updateResult = await client.query(
          `UPDATE bids SET bid_amount = $1, bid_time = CURRENT_TIMESTAMP
            WHERE item_id = $2 AND user_id = $3 AND status = 'active'
        RETURNING *`,
          [bidAmount, itemId, bidder.id]
        );
        bid = updateResult.rows[0];
      } else {
        const insertResult = await client.query(
          `INSERT INTO bids (item_id, user_id, bid_amount, status)
           VALUES ($1, $2, $3, 'active')
           RETURNING *`,
          [itemId, bidder.id, bidAmount]
        );
        bid = insertResult.rows[0];
      }

      const rankResult = await client.query(
        `SELECT rank FROM user_bid_rankings WHERE bid_id = $1`,
        [bid.id]
      );

      return { bid, bidder, token, isUpdate, rank: rankResult.rows[0]?.rank };
    });

    // ---- 4. Build the response ----
    const response = {
      success: true,
      message: guest
        ? 'Welcome! Your bid has been placed successfully.'
        : outcome.isUpdate
        ? 'Your bid has been updated successfully!'
        : 'Bid placed successfully!',
      data: {
        bid: {
          id: outcome.bid.id,
          bidAmount: parseFloat(outcome.bid.bid_amount),
          bidTime: outcome.bid.bid_time,
          rank: outcome.rank ? parseInt(outcome.rank, 10) : 1
        }
      }
    };

    // Token + user data only for newly created guest accounts
    if (outcome.token) {
      response.token = outcome.token;
      response.user = {
        id: outcome.bidder.id,
        name: `${outcome.bidder.first_name} ${outcome.bidder.last_name}`,
        mobile: outcome.bidder.mobile,
        firstName: outcome.bidder.first_name,
        lastName: outcome.bidder.last_name
      };
    }

    res.status(201).json(response);
  } catch (error) {
    if (error instanceof BidError) {
      return res.status(error.status).json({ success: false, message: error.message });
    }
    console.error('Place bid error:', error);
    res.status(500).json({ success: false, message: 'Failed to place bid' });
  }
});

// ---------------------------------------------------------------
// Single item (public, optional auth)
// ---------------------------------------------------------------
router.get('/:id', optionalAuth, validateIdParam, async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user?.id;

    const itemResult = await query(
      `SELECT i.*,
              c.name AS category_name, c.slug AS category_slug,
              COALESCE(MAX(b.bid_amount), i.base_price) AS current_price,
              COUNT(b.id) AS total_bids,
              COUNT(DISTINCT b.user_id) AS total_bidders
         FROM items i
         JOIN categories c ON c.id = i.category_id
         LEFT JOIN bids b ON b.item_id = i.id AND b.status = 'active'
        WHERE i.id = $1
        GROUP BY i.id, c.id`,
      [id]
    );

    // Pending / rejected / cancelled listings are not public
    if (
      itemResult.rows.length === 0 ||
      !['active', 'ended', 'sold'].includes(itemResult.rows[0].status)
    ) {
      return res.status(404).json({ success: false, message: 'Item not found' });
    }

    const item = itemResult.rows[0];
    const totalBids = parseInt(item.total_bids, 10);
    const currentPrice = parseFloat(item.current_price);
    const minIncrement = parseFloat(item.min_increment);
    const state = auctionState(item.start_at, item.end_at);

    let userBidInfo = null;
    if (userId) {
      const userBidResult = await query(
        `SELECT b.bid_amount, b.bid_time, r.rank
           FROM bids b
           LEFT JOIN user_bid_rankings r ON b.id = r.bid_id
          WHERE b.item_id = $1 AND b.user_id = $2 AND b.status = 'active'
          ORDER BY b.bid_amount DESC, b.bid_time ASC
          LIMIT 1`,
        [id, userId]
      );

      if (userBidResult.rows.length > 0) {
        const ub = userBidResult.rows[0];
        userBidInfo = {
          bidAmount: parseFloat(ub.bid_amount),
          rank: ub.rank ? parseInt(ub.rank, 10) : null,
          bidTime: ub.bid_time
        };
      }
    }

    res.status(200).json({
      success: true,
      data: {
        item: {
          id: item.id,
          title: item.title,
          brand: item.brand,
          description: item.description,
          condition: item.condition,
          location: item.location,
          category: { id: item.category_id, name: item.category_name, slug: item.category_slug },
          imageUrl: imagesOf(item)[0] || null,
          images: imagesOf(item),
          attributes: item.attributes || {},
          basePrice: parseFloat(item.base_price),
          currentPrice,
          minIncrement,
          // The smallest bid the server will accept right now
          minNextBid: totalBids === 0 ? parseFloat(item.base_price) : currentPrice + minIncrement,
          totalBids,
          totalBidders: parseInt(item.total_bidders, 10),
          startAt: item.start_at,
          endAt: item.end_at,
          status: item.status,
          state,
          auctionActive: state === 'live' && item.status === 'active'
        },
        userBidInfo,
        serverTime: new Date().toISOString()
      }
    });
  } catch (error) {
    console.error('Get item error:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch item details' });
  }
});

module.exports = router;
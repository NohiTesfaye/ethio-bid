const express = require('express');
const router = express.Router();
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const QRCode = require('qrcode');
const ExcelJS = require('exceljs');
const { query } = require('../config/database');
const { authenticateAdmin } = require('../middleware/auth');
const {
  validateAdminLogin,
  validateItemCreation,
  validateItemUpdate,
  validateIdParam
} = require('../middleware/validation');

const FRONTEND_URL = () => process.env.FRONTEND_URL || 'http://localhost:3000';
const itemUrl = (id) => `${FRONTEND_URL()}/item/${id}`;

// Addis Ababa local time for reports (UTC+3)
const addisTime = (d) =>
  d ? new Date(d).toLocaleString('en-GB', { timeZone: 'Africa/Addis_Ababa' }) : '';

// Shape one item row for admin responses
const formatItem = (i) => ({
  id: i.id,
  title: i.title,
  brand: i.brand,
  description: i.description,
  condition: i.condition,
  location: i.location,
  category: i.category_id
    ? { id: i.category_id, name: i.category_name, slug: i.category_slug }
    : undefined,
  categoryId: i.category_id,
  imageUrl: i.image_url,
  images: i.images || [],
  attributes: i.attributes || {},
  basePrice: parseFloat(i.base_price),
  minIncrement: parseFloat(i.min_increment),
  currentPrice: i.current_price !== undefined ? parseFloat(i.current_price) : undefined,
  totalBids: i.total_bids !== undefined ? parseInt(i.total_bids, 10) : undefined,
  totalBidders: i.total_bidders !== undefined ? parseInt(i.total_bidders, 10) : undefined,
  startAt: i.start_at,
  endAt: i.end_at,
  status: i.status,
  sellerId: i.seller_id,
  createdAt: i.created_at
});

// ---------------------------------------------------------------
// Admin Login
// ---------------------------------------------------------------
router.post('/login', validateAdminLogin, async (req, res) => {
  try {
    const { username, password } = req.body;

    const result = await query(
      'SELECT id, username, password_hash, email FROM admins WHERE username = $1',
      [username]
    );

    if (result.rows.length === 0) {
      return res.status(401).json({ success: false, message: 'Invalid credentials' });
    }

    const admin = result.rows[0];
    const isPasswordValid = await bcrypt.compare(password, admin.password_hash);

    if (!isPasswordValid) {
      return res.status(401).json({ success: false, message: 'Invalid credentials' });
    }

    await query('UPDATE admins SET last_login = CURRENT_TIMESTAMP WHERE id = $1', [admin.id]);

    const token = jwt.sign(
      { adminId: admin.id, username: admin.username, type: 'admin' },
      process.env.JWT_SECRET,
      { expiresIn: process.env.JWT_EXPIRES_IN || '7d' }
    );

    res.status(200).json({
      success: true,
      message: 'Login successful',
      data: {
        admin: { id: admin.id, username: admin.username, email: admin.email },
        token
      }
    });
  } catch (error) {
    console.error('Admin login error:', error);
    res.status(500).json({ success: false, message: 'Login failed. Please try again.' });
  }
});

// ---------------------------------------------------------------
// Categories (admin sees all, including inactive)
// ---------------------------------------------------------------
router.get('/categories', authenticateAdmin, async (req, res) => {
  try {
    const result = await query(
      'SELECT id, name, slug, sort_order, is_active FROM categories ORDER BY sort_order, id'
    );
    res.status(200).json({
      success: true,
      data: {
        categories: result.rows.map((c) => ({
          id: c.id,
          name: c.name,
          slug: c.slug,
          sortOrder: c.sort_order,
          isActive: c.is_active
        }))
      }
    });
  } catch (error) {
    console.error('Get categories error:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch categories' });
  }
});

// ---------------------------------------------------------------
// Create item (admin listings go live immediately: status 'active', seller_id NULL)
// ---------------------------------------------------------------
router.post('/items', authenticateAdmin, validateItemCreation, async (req, res) => {
  try {
    const {
      title, brand, categoryId, description, condition, basePrice, minIncrement,
      location, imageUrl, images, attributes, startAt, endAt
    } = req.body;

    const categoryResult = await query(
      'SELECT id FROM categories WHERE id = $1 AND is_active = TRUE',
      [categoryId]
    );
    if (categoryResult.rows.length === 0) {
      return res.status(400).json({ success: false, message: 'Category not found' });
    }

    const qrCodeData = `ITEM${Date.now()}${crypto.randomBytes(6).toString('hex')}`;

    const result = await query(
      `INSERT INTO items
         (title, brand, category_id, description, condition, base_price, min_increment,
          location, image_url, images, attributes, start_at, end_at, qr_code_data,
          status, seller_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,'active',NULL)
       RETURNING *`,
      [
        title,
        brand || null,
        categoryId,
        description || null,
        condition || 'used',
        basePrice,
        minIncrement || 100,
        location || null,
        imageUrl || null,
        JSON.stringify(images || []),
        JSON.stringify(attributes || {}),
        startAt,
        endAt,
        qrCodeData
      ]
    );

    const item = result.rows[0];
    const url = itemUrl(item.id);
    const qrCode = await QRCode.toDataURL(url);

    res.status(201).json({
      success: true,
      message: 'Item created successfully',
      data: { item: { ...formatItem(item), qrCode, itemUrl: url } }
    });
  } catch (error) {
    console.error('Create item error:', error);
    res.status(500).json({ success: false, message: 'Failed to create item' });
  }
});

// ---------------------------------------------------------------
// List all items (any status)   ?status=pending_review  ?category=<id>
// ---------------------------------------------------------------
router.get('/items', authenticateAdmin, async (req, res) => {
  try {
    const where = [];
    const params = [];

    if (req.query.status) {
      params.push(String(req.query.status));
      where.push(`i.status = $${params.length}`);
    }
    if (req.query.category && /^\d+$/.test(String(req.query.category))) {
      params.push(parseInt(req.query.category, 10));
      where.push(`i.category_id = $${params.length}`);
    }

    const result = await query(
      `SELECT i.*,
              c.name AS category_name, c.slug AS category_slug,
              COALESCE(MAX(b.bid_amount), i.base_price) AS current_price,
              COUNT(b.id) AS total_bids,
              COUNT(DISTINCT b.user_id) AS total_bidders
         FROM items i
         JOIN categories c ON c.id = i.category_id
         LEFT JOIN bids b ON b.item_id = i.id AND b.status = 'active'
         ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
        GROUP BY i.id, c.id
        ORDER BY i.created_at DESC`,
      params
    );

    res.status(200).json({ success: true, data: { items: result.rows.map(formatItem) } });
  } catch (error) {
    console.error('Get items error:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch items' });
  }
});

// ---------------------------------------------------------------
// QR code for one item (plain QR image as data URL; the frontend adds the title text)
// ---------------------------------------------------------------
router.get('/items/:id/qrcode', authenticateAdmin, validateIdParam, async (req, res) => {
  try {
    const result = await query('SELECT id, title, brand FROM items WHERE id = $1', [req.params.id]);
    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Item not found' });
    }

    const item = result.rows[0];
    const url = itemUrl(item.id);
    const qrCode = await QRCode.toDataURL(url, { width: 400, margin: 2 });

    res.status(200).json({
      success: true,
      data: { item: { id: item.id, title: item.title, brand: item.brand, qrCode, itemUrl: url } }
    });
  } catch (error) {
    console.error('Get QR code error:', error);
    res.status(500).json({ success: false, message: 'Failed to generate QR code' });
  }
});

// ---------------------------------------------------------------
// Update item (also used to approve/reject/cancel via "status")
// Once an item has bids, the price rules and start time are locked.
// ---------------------------------------------------------------
const LOCKED_AFTER_BIDS = ['basePrice', 'minIncrement', 'categoryId', 'startAt'];

const COLUMN_MAP = {
  title: 'title',
  brand: 'brand',
  categoryId: 'category_id',
  description: 'description',
  condition: 'condition',
  basePrice: 'base_price',
  minIncrement: 'min_increment',
  location: 'location',
  imageUrl: 'image_url',
  startAt: 'start_at',
  endAt: 'end_at',
  status: 'status'
};

router.put('/items/:id', authenticateAdmin, validateItemUpdate, async (req, res) => {
  try {
    const { id } = req.params;

    const currentResult = await query('SELECT * FROM items WHERE id = $1', [id]);
    if (currentResult.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Item not found' });
    }
    const current = currentResult.rows[0];

    const updates = [];
    const values = [];
    const add = (column, value) => {
      values.push(value);
      updates.push(`${column} = $${values.length}`);
    };

    for (const [field, column] of Object.entries(COLUMN_MAP)) {
      if (req.body[field] !== undefined) add(column, req.body[field]);
    }
    if (req.body.images !== undefined) add('images', JSON.stringify(req.body.images));
    if (req.body.attributes !== undefined) add('attributes', JSON.stringify(req.body.attributes));

    if (updates.length === 0) {
      return res.status(400).json({ success: false, message: 'No fields to update' });
    }

    // Lock sensitive fields once bidding has started
    const lockedTouched = LOCKED_AFTER_BIDS.filter((f) => req.body[f] !== undefined);
    if (lockedTouched.length > 0) {
      const bidCount = await query(
        `SELECT COUNT(*) AS n FROM bids WHERE item_id = $1 AND status = 'active'`,
        [id]
      );
      if (parseInt(bidCount.rows[0].n, 10) > 0) {
        return res.status(409).json({
          success: false,
          message: `This item already has bids, so these fields can't change: ${lockedTouched.join(', ')}`
        });
      }
    }

    // Keep the auction window valid after the edit
    const newStart = req.body.startAt !== undefined ? new Date(req.body.startAt) : new Date(current.start_at);
    const newEnd = req.body.endAt !== undefined ? new Date(req.body.endAt) : new Date(current.end_at);
    if (newEnd <= newStart) {
      return res.status(400).json({ success: false, message: 'End time must be after start time' });
    }

    if (req.body.categoryId !== undefined) {
      const cat = await query('SELECT id FROM categories WHERE id = $1 AND is_active = TRUE', [req.body.categoryId]);
      if (cat.rows.length === 0) {
        return res.status(400).json({ success: false, message: 'Category not found' });
      }
    }

    values.push(id);
    const result = await query(
      `UPDATE items SET ${updates.join(', ')} WHERE id = $${values.length} RETURNING *`,
      values
    );

    res.status(200).json({
      success: true,
      message: 'Item updated successfully',
      data: { item: formatItem(result.rows[0]) }
    });
  } catch (error) {
    console.error('Update item error:', error);
    res.status(500).json({ success: false, message: 'Failed to update item' });
  }
});

// ---------------------------------------------------------------
// Delete item (only if nobody has bid; otherwise set status to "cancelled")
// ---------------------------------------------------------------
router.delete('/items/:id', authenticateAdmin, validateIdParam, async (req, res) => {
  try {
    const { id } = req.params;

    const bidCount = await query('SELECT COUNT(*) AS n FROM bids WHERE item_id = $1', [id]);
    if (parseInt(bidCount.rows[0].n, 10) > 0) {
      return res.status(409).json({
        success: false,
        message: 'This item has bids and cannot be deleted. Set its status to "cancelled" instead.'
      });
    }

    const result = await query('DELETE FROM items WHERE id = $1 RETURNING id', [id]);
    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Item not found' });
    }

    res.status(200).json({ success: true, message: 'Item deleted successfully' });
  } catch (error) {
    console.error('Delete item error:', error);
    res.status(500).json({ success: false, message: 'Failed to delete item' });
  }
});

// ---------------------------------------------------------------
// All bids
// ---------------------------------------------------------------
router.get('/bids', authenticateAdmin, async (req, res) => {
  try {
    const result = await query(
      `SELECT b.id, b.bid_amount, b.bid_time,
              i.id AS item_id, i.title, i.brand,
              c.name AS category_name,
              u.first_name, u.last_name, u.mobile,
              RANK() OVER (PARTITION BY b.item_id ORDER BY b.bid_amount DESC, b.bid_time ASC) AS rank
         FROM bids b
         JOIN items i ON b.item_id = i.id
         JOIN categories c ON c.id = i.category_id
         JOIN users u ON b.user_id = u.id
        WHERE b.status = 'active'
        ORDER BY i.title, b.bid_amount DESC, b.bid_time ASC`
    );

    const bids = result.rows.map((b) => ({
      id: b.id,
      bidAmount: parseFloat(b.bid_amount),
      bidTime: b.bid_time,
      rank: parseInt(b.rank, 10),
      item: { id: b.item_id, title: b.title, brand: b.brand, category: b.category_name },
      user: { firstName: b.first_name, lastName: b.last_name, mobile: b.mobile }
    }));

    res.status(200).json({ success: true, data: { bids } });
  } catch (error) {
    console.error('Get bids error:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch bids' });
  }
});

// ---------------------------------------------------------------
// Dashboard statistics
// ---------------------------------------------------------------
router.get('/dashboard-stats', authenticateAdmin, async (req, res) => {
  try {
    const stats = await query(`
      SELECT
        (SELECT COUNT(*) FROM items WHERE status = 'active' AND end_at > NOW()) AS open_items,
        (SELECT COUNT(*) FROM items WHERE status = 'pending_review') AS pending_items,
        (SELECT COUNT(*) FROM items WHERE end_at <= NOW() AND status IN ('active','ended','sold')) AS closed_items,
        (SELECT COUNT(*) FROM users) AS total_users,
        (SELECT COUNT(*) FROM bids WHERE status = 'active') AS total_bids,
        (SELECT COALESCE(SUM(bid_amount), 0) FROM (
           SELECT DISTINCT ON (item_id) bid_amount
             FROM bids
            WHERE status = 'active'
            ORDER BY item_id, bid_amount DESC, bid_time ASC
         ) AS highest_bids) AS total_bid_value
    `);

    const s = stats.rows[0];
    res.status(200).json({
      success: true,
      data: {
        openItems: parseInt(s.open_items, 10),
        pendingItems: parseInt(s.pending_items, 10),
        closedItems: parseInt(s.closed_items, 10),
        totalUsers: parseInt(s.total_users, 10),
        totalBids: parseInt(s.total_bids, 10),
        totalBidValue: parseFloat(s.total_bid_value)
      }
    });
  } catch (error) {
    console.error('Get dashboard stats error:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch dashboard statistics' });
  }
});

// ---------------------------------------------------------------
// Excel export: sheet 1 = winners of closed auctions (who to call), sheet 2 = every bid
// ---------------------------------------------------------------
router.get('/generate-bidding-rank-excel', authenticateAdmin, async (req, res) => {
  try {
    const winners = await query(`
      SELECT DISTINCT ON (i.id)
             i.id, i.title, i.brand, c.name AS category, i.location, i.end_at,
             u.first_name, u.last_name, u.mobile,
             b.bid_amount, b.bid_time
        FROM items i
        JOIN categories c ON c.id = i.category_id
        JOIN bids b ON b.item_id = i.id AND b.status = 'active'
        JOIN users u ON u.id = b.user_id
       WHERE i.end_at <= NOW() AND i.status IN ('active','ended','sold')
       ORDER BY i.id, b.bid_amount DESC, b.bid_time ASC
    `);

    const allBids = await query(`
      SELECT i.title, c.name AS category,
             u.first_name, u.last_name, u.mobile,
             b.bid_amount, b.bid_time,
             RANK() OVER (PARTITION BY b.item_id ORDER BY b.bid_amount DESC, b.bid_time ASC) AS rank
        FROM bids b
        JOIN items i ON b.item_id = i.id
        JOIN categories c ON c.id = i.category_id
        JOIN users u ON b.user_id = u.id
       WHERE b.status = 'active'
       ORDER BY i.title, rank
    `);

    const workbook = new ExcelJS.Workbook();
    const headerStyle = {
      font: { bold: true, color: { argb: 'FFFFFFFF' } },
      fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F4E79' } },
      alignment: { vertical: 'middle', horizontal: 'center', wrapText: true }
    };
    const styleHeader = (sheet) => {
      const row = sheet.getRow(1);
      row.height = 26;
      row.eachCell((cell) => Object.assign(cell, headerStyle));
      sheet.views = [{ state: 'frozen', ySplit: 1 }];
    };

    // Sheet 1: winners
    const ws = workbook.addWorksheet('Winners');
    ws.columns = [
      { header: 'Item', key: 'title', width: 36 },
      { header: 'Category', key: 'category', width: 18 },
      { header: 'Location', key: 'location', width: 16 },
      { header: 'Winner', key: 'winner', width: 26 },
      { header: 'Mobile', key: 'mobile', width: 16 },
      { header: 'Winning bid (ETB)', key: 'amount', width: 20, style: { numFmt: '#,##0.00' } },
      { header: 'Auction ended', key: 'ended', width: 22 }
    ];
    styleHeader(ws);
    winners.rows.forEach((w) => {
      ws.addRow({
        title: w.brand ? `${w.brand} ${w.title}` : w.title,
        category: w.category,
        location: w.location || '',
        winner: `${w.first_name} ${w.last_name}`,
        mobile: w.mobile,
        amount: parseFloat(w.bid_amount),
        ended: addisTime(w.end_at)
      });
    });

    // Sheet 2: all bids
    const wb = workbook.addWorksheet('All bids');
    wb.columns = [
      { header: 'Item', key: 'title', width: 36 },
      { header: 'Category', key: 'category', width: 18 },
      { header: 'Rank', key: 'rank', width: 8 },
      { header: 'Bidder', key: 'bidder', width: 26 },
      { header: 'Mobile', key: 'mobile', width: 16 },
      { header: 'Bid (ETB)', key: 'amount', width: 16, style: { numFmt: '#,##0.00' } },
      { header: 'Bid time (Addis)', key: 'time', width: 22 }
    ];
    styleHeader(wb);
    allBids.rows.forEach((b) => {
      wb.addRow({
        title: b.title,
        category: b.category,
        rank: parseInt(b.rank, 10),
        bidder: `${b.first_name} ${b.last_name}`,
        mobile: b.mobile,
        amount: parseFloat(b.bid_amount),
        time: addisTime(b.bid_time)
      });
    });

    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    res.setHeader('Content-Disposition', `attachment; filename=auction_report_${Date.now()}.xlsx`);

    await workbook.xlsx.write(res);
    res.end();
  } catch (error) {
    console.error('Error generating Excel:', error);
    res.status(500).json({ success: false, message: 'Failed to generate Excel file' });
  }
});

// ---------------------------------------------------------------
// Users
// ---------------------------------------------------------------
router.get('/users', authenticateAdmin, async (req, res) => {
  try {
    const result = await query(
      `SELECT u.id, u.first_name, u.last_name, u.mobile, u.created_at, u.seller_status,
              (SELECT COUNT(*) FROM bids b WHERE b.user_id = u.id AND b.status = 'active') AS total_bids
         FROM users u
        ORDER BY u.created_at DESC`
    );

    const users = result.rows.map((u) => ({
      id: u.id,
      firstName: u.first_name,
      lastName: u.last_name,
      mobile: u.mobile,
      sellerStatus: u.seller_status,
      totalBids: parseInt(u.total_bids, 10),
      createdAt: u.created_at
    }));

    res.status(200).json({ success: true, data: { users } });
  } catch (error) {
    console.error('Get users error:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch users' });
  }
});

module.exports = router;
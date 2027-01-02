const User = require("../models/User");
const bcrypt = require("bcryptjs");
const { Op, QueryTypes } = require("sequelize");
const LeaderboardPerformance = require("../models/LeaderboardPerformance");
const { sequelize } = require("../config/db");
const Activity = require("../models/Activity");
const Attendance = require("../models/Attendance");
const Leave = require("../models/Leave");
const Upload = require("../models/Upload");
const FileShare = require("../models/FileShare");
const PasswordReset = require("../models/PasswordReset");
const Lead = require("../models/Lead");
const Notification = require("../models/Notification");

const {
  toPublicUser,
  toPlainObject,
  toPlainArray,
  normalizeProfessional,
  normalizeStoredImageUrl,
} = require("../utils/userNormalizer");
const { matchesEmploymentStatus, normalizeEmploymentStatusFilter } = require("../utils/employmentStatus");
const { clearCachedUser } = require("../middleware/authMiddleware");
const { isAdminLikeRole, normalizeRole } = require("../utils/roleUtils");

const MANAGER_LIKE_ROLES = ["manager", "master"];
const MASTER_MANAGED_ROLES = ["manager", "master", "admin", "hr"];
const STAFF_ACCOUNT_ROLES = ["employee", "manager", "master"];

const isManagerLikeRole = (role) => MANAGER_LIKE_ROLES.includes(normalizeRole(role));

const normalizeOptionalEmail = (email) => {
  const normalized = String(email || "").trim().toLowerCase();
  return normalized || null;
};

const normalizeUserNameCandidate = (value) => {
  const normalized = String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._\-\s]/g, " ")
    .replace(/\s+/g, ".")
    .replace(/\.{2,}/g, ".")
    .replace(/^[._-]+|[._-]+$/g, "");

  if (!normalized) {
    return "user";
  }

  if (normalized.length >= 3) {
    return normalized.slice(0, 30);
  }

  return `${normalized}${"user".slice(normalized.length)}`.slice(0, 30);
};

const resolveUniqueUserName = async ({
  userName,
  name,
  email,
  excludeUserId,
}) => {
  const emailPrefix = String(email || "").trim().split("@")[0];
  const baseUserName = normalizeUserNameCandidate(
    userName || emailPrefix || name || "user",
  );
  const baseWhere = excludeUserId ? { id: { [Op.ne]: excludeUserId } } : {};
  let candidate = baseUserName;
  let suffix = 1;

  while (true) {
    const existingUser = await User.findOne({
      where: {
        ...baseWhere,
        userName: candidate,
      },
      attributes: ["id"],
    });

    if (!existingUser) {
      return candidate;
    }

    const nextSuffix = `.${suffix}`;
    candidate = `${baseUserName.slice(0, Math.max(3, 30 - nextSuffix.length))}${nextSuffix}`;
    suffix += 1;
  }
};

const sanitizeStoredImageUrl = (value) => {
  return normalizeStoredImageUrl(value);
};

const toNumber = (value, fallback = 0) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

const normalizeLeaveBalancePayload = (value) => {
  const raw = toPlainObject(value, {});
  const normalized = {};

  for (const [rawType, rawConfig] of Object.entries(raw)) {
    const type = String(rawType || "").trim().toLowerCase();
    const key = type === "medical" ? "special" : type;

    if (!["annual", "casual", "special", "unpaid"].includes(key)) {
      continue;
    }

    const configObject = toPlainObject(rawConfig, null);
    const totalSource =
      configObject && typeof configObject === "object"
        ? configObject.total ?? configObject.assigned ?? configObject.allocation ?? rawConfig
        : rawConfig;
    const total = Math.max(0, toNumber(totalSource, 0));
    const halfDay = toNumber(configObject?.halfDay ?? configObject?.half_day, 0) > 0 ? 1 : 0;
    const remainingSource =
      configObject?.remaining ??
      configObject?.left ??
      configObject?.available ??
      configObject?.balance;
    const explicitUsedSource =
      configObject?.used ??
      configObject?.usedDays ??
      configObject?.taken ??
      configObject?.spent;
    const effectiveUsed =
      explicitUsedSource !== undefined
        ? Math.max(0, toNumber(explicitUsedSource, 0))
        : Math.max(0, total - Math.max(0, toNumber(remainingSource, total)));
    const remaining = Math.max(0, total - effectiveUsed);

    normalized[key] = {
      total,
      used: effectiveUsed,
      left: remaining,
      remaining,
      halfDay,
      accessGranted: key === "unpaid" ? true : total > 0,
      ...(key === "unpaid" ? { unlimited: true } : {}),
    };
  }

  return normalized;
};

const normalizeApprovalStatus = (value, fallback = "approved") => {
  const normalized = String(value || fallback).trim().toLowerCase();
  return ["pending", "approved"].includes(normalized) ? normalized : fallback;
};

const extractProfessional = (payload = {}, existingProfessional = {}) => {
  const professionalPayload = toPlainObject(payload.professional, {});
  const existing = normalizeProfessional(existingProfessional);
  const payloadLeaveBalance =
    professionalPayload.leaveBalance ||
    professionalPayload.leaveBalances ||
    payload.leaveBalance ||
    payload.leaveBalances;

  const rawDepartments =
    professionalPayload.departments ??
    payload.departments ??
    existing.departments;
  const fallbackDepartment = String(
    professionalPayload.department ??
      payload.department ??
      existing.department ??
      ""
  ).trim();
  const normalizedDepartments = Array.isArray(rawDepartments)
    ? [...new Set(rawDepartments.map((d) => String(d || "").trim()).filter(Boolean))]
    : fallbackDepartment
      ? [fallbackDepartment]
      : [];
  const primaryDepartment = normalizedDepartments[0] || fallbackDepartment || "";

  return {
    ...existing,
    ...professionalPayload,
    employeeId:
      professionalPayload.employeeId ??
      payload.employeeId ??
      existing.employeeId ??
      "",
    designation:
      professionalPayload.designation ??
      payload.designation ??
      existing.designation ??
      "",
    department: primaryDepartment,
    departments: normalizedDepartments,
    ...(payloadLeaveBalance !== undefined ? { leaveBalance: normalizeLeaveBalancePayload(payloadLeaveBalance) } : {}),
  };
};

const handleAdminUserError = (res, err) => {
  if (err?.name === "SequelizeUniqueConstraintError") {
    const duplicateField = err.errors?.[0]?.path || "field";
    return res.status(409).json({ message: `${duplicateField} already exists` });
  }

  if (err?.name === "SequelizeValidationError") {
    return res.status(400).json({ message: err.errors?.[0]?.message || "Validation failed" });
  }

  return res.status(500).json({ message: err.message || "Server error" });
};

const handleDeleteUserError = (res, err, label) => {
  const isForeignKeyConstraintError =
    err?.name === "SequelizeForeignKeyConstraintError" ||
    err?.original?.code === "ER_ROW_IS_REFERENCED_2" ||
    err?.parent?.code === "ER_ROW_IS_REFERENCED_2";

  if (isForeignKeyConstraintError) {
    return res.status(409).json({
      success: false,
      message: `Unable to delete ${label}. Dependent records still exist.`,
      code: "FK_CONSTRAINT_ERROR",
    });
  }

  return res.status(500).json({
    success: false,
    message: err?.message || `Failed to delete ${label}`,
  });
};

const buildReferenceWhere = (id, referenceKeys = ["userId"]) => {
  const keys = Array.isArray(referenceKeys)
    ? referenceKeys.map((value) => String(value || "").trim()).filter(Boolean)
    : [String(referenceKeys || "userId").trim()];

  if (keys.length === 0) {
    return {};
  }

  if (keys.length === 1) {
    return { [keys[0]]: id };
  }

  return {
    [Op.or]: keys.map((key) => ({ [key]: id })),
  };
};

const runUpdateTasks = async (tasks, { id, transaction }) => {
  for (const task of tasks) {
    const where =
      typeof task.where === "function"
        ? task.where(id)
        : buildReferenceWhere(id, task.referenceKeys);
    const values = typeof task.values === "function" ? task.values(id) : task.values;
    await task.model.update(values, { where, transaction });
  }
};

const runDestroyTasks = async (tasks, { id, transaction }) => {
  for (const task of tasks) {
    const where =
      typeof task.where === "function"
        ? task.where(id)
        : buildReferenceWhere(id, task.referenceKeys);
    await task.model.destroy({ where, transaction });
  }
};

const USER_REFERENCE_UPDATE_TASKS = [
  {
    model: Leave,
    referenceKeys: ["actionById"],
    values: { actionById: null },
  },
  {
    model: Lead,
    referenceKeys: ["assignedToId"],
    values: {
      assignedTo: "",
      assignedToId: "",
      assignedDate: null,
      leadPool: "SL_EMP_UNASSIGNED",
      wasEverAssigned: true,
    },
  },
  {
    model: Lead,
    referenceKeys: ["followUpSetById"],
    values: () => ({
      followUp: "",
      followUpSetById: "",
      followUpSetBy: "",
      followUpSetAt: null,
      followUpHandled: true,
      followUpHandledAt: new Date(),
      followUpHandledById: "",
    }),
  },
  {
    model: Lead,
    referenceKeys: ["followUpHandledById"],
    values: { followUpHandledById: "" },
  },
];

const USER_REFERENCE_DELETE_TASKS = [
  { model: PasswordReset, referenceKeys: ["userId"] },
  { model: Notification, referenceKeys: ["userId"] },
  { model: LeaderboardPerformance, referenceKeys: ["employeeId"] },
  { model: Leave, referenceKeys: ["userId"] },
  { model: Attendance, referenceKeys: ["userId"] },
  { model: Activity, referenceKeys: ["userId"] },
];

const FK_HANDLED_TABLES = new Set([
  "users",
  "password_resets",
  "notifications",
  "leaderboard_performances",
  "leaves",
  "attendances",
  "activities",
  "uploads",
  "file_shares",
]);

const quoteIdentifier = (value) => `\`${String(value || "").replace(/`/g, "``")}\``;

const removeUserFromScopedFileShares = async (id, transaction) => {
  const scopedShares = await FileShare.findAll({
    where: { scope: "users" },
    attributes: ["id", "sharedWith"],
    transaction,
  });

  for (const share of scopedShares) {
    const sharedWith = Array.isArray(share.sharedWith) ? share.sharedWith : [];
    if (!sharedWith.some((entry) => String(entry) === id)) {
      continue;
    }

    const nextSharedWith = sharedWith.filter((entry) => String(entry) !== id);
    await share.update({ sharedWith: nextSharedWith }, { transaction });
  }
};

const deleteUnhandledUserForeignKeyRows = async (id, transaction) => {
  let foreignKeys = [];
  try {
    foreignKeys = await sequelize.query(
      `
        SELECT
          TABLE_NAME AS tableName,
          COLUMN_NAME AS columnName
        FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE
        WHERE TABLE_SCHEMA = DATABASE()
          AND REFERENCED_TABLE_NAME = 'users'
          AND REFERENCED_COLUMN_NAME = 'id'
      `,
      { type: QueryTypes.SELECT, transaction }
    );
  } catch (error) {
    // Keep deletion flow functional even if metadata visibility is restricted.
    console.warn("Could not inspect INFORMATION_SCHEMA for dynamic user cleanup:", error.message);
    return;
  }

  for (const reference of foreignKeys) {
    const tableName = String(reference?.tableName || "").trim();
    const columnName = String(reference?.columnName || "").trim();
    if (!tableName || !columnName) {
      continue;
    }

    if (FK_HANDLED_TABLES.has(tableName.toLowerCase())) {
      continue;
    }

    const sql = `DELETE FROM ${quoteIdentifier(tableName)} WHERE ${quoteIdentifier(columnName)} = :id`;
    await sequelize.query(sql, {
      replacements: { id },
      transaction,
    });
  }
};

const purgeUserRecords = async (userId, transaction) => {
  const id = String(userId || "").trim();
  if (!id) return;

  await runUpdateTasks(USER_REFERENCE_UPDATE_TASKS, { id, transaction });
  await runDestroyTasks(USER_REFERENCE_DELETE_TASKS, { id, transaction });

  const userUploads = await Upload.findAll({
    where: { userId: id },
    attributes: ["id"],
    transaction,
  });
  const uploadIds = userUploads.map((item) => item.id).filter(Boolean);
  if (uploadIds.length > 0) {
    await FileShare.destroy({
      where: { fileId: { [Op.in]: uploadIds } },
      transaction,
    });
  }

  // Shares created by user should be removed.
  await FileShare.destroy({ where: { sharedById: id }, transaction });

  // Remove user from targeted share lists.
  await removeUserFromScopedFileShares(id, transaction);

  await Upload.destroy({ where: { userId: id }, transaction });

  // Final safety net: delete any FK-linked rows in additional tables not yet mapped in code.
  await deleteUnhandledUserForeignKeyRows(id, transaction);
};

const deleteUserWithDependencies = async ({ id, role }) => {
  const roles = Array.isArray(role)
    ? role.map((item) => normalizeRole(item)).filter(Boolean)
    : [normalizeRole(role)].filter(Boolean);
  const roleWhere =
    roles.length > 1 ? { [Op.in]: roles } : roles[0];

  return sequelize.transaction(async (transaction) => {
    const user = await User.findOne({
      where: { id, role: roleWhere },
      transaction,
    });

    if (!user) {
      return { deleted: false };
    }

    await purgeUserRecords(id, transaction);
    await user.destroy({ transaction });
    return { deleted: true };
  });
};

// Admin → Add Manager
const addManager = async (req, res) => {
  try {
    const { name, userName, email, password, phone } = req.body;
    const requestedRole = normalizeRole(req.body?.role || "manager");

    if (!name || !userName || !email || !password) {
      return res.status(400).json({ message: "name, userName, email and password are required" });
    }

    if (!isManagerLikeRole(requestedRole)) {
      return res.status(400).json({ message: "Invalid role. Allowed roles: manager, master" });
    }

    if (requestedRole === "master" && !isAdminLikeRole(req.user?.role)) {
      return res.status(403).json({ message: "Only admins or masters can create master users" });
    }

    const normalizedEmail = normalizeOptionalEmail(email);
    const hashed = await bcrypt.hash(password, 10);

    const manager = await User.create({
      name,
      email: normalizedEmail,
      phone,
      userName,
      password: hashed,
      role: requestedRole,
      approvalStatus: "approved",
      approvedAt: new Date(),
      professional: extractProfessional(req.body),
      emergencyContact: toPlainObject(req.body.emergencyContact, {}),
      bank: toPlainObject(req.body.bank, {}),
      documents: toPlainArray(req.body.documents, []),
      profileImageUrl: sanitizeStoredImageUrl(req.body.profileImageUrl),
      profileImageFileName: req.body.profileImageFileName || "",
      dob: req.body.dob || null,
      gender: req.body.gender || "Not specified",
      nationality: req.body.nationality || "",
      addressLine: req.body.addressLine || "",
      city: req.body.city || "",
      state: req.body.state || "",
      postalCode: req.body.postalCode || "",
      bio: req.body.bio || "",
      skills: toPlainArray(req.body.skills, []),
    });

    res.status(201).json(toPublicUser(manager));
  } catch (err) {
    return handleAdminUserError(res, err);
  }
};

// Admin + Manager → Add Employee
const addEmployee = async (req, res) => {
  try {
    const { name, userName, email, password, phone } = req.body;
    const requestedRole = normalizeRole(req.body?.role || "employee");

    if (!name || !password) {
      return res.status(400).json({ message: "name and password are required" });
    }

    if (!STAFF_ACCOUNT_ROLES.includes(requestedRole)) {
      return res.status(400).json({ message: "Invalid role. Allowed roles: employee, manager, master" });
    }

    if (requestedRole === "master" && !isAdminLikeRole(req.user?.role)) {
      return res.status(403).json({ message: "Only admins or masters can create master users" });
    }

    const normalizedEmail = normalizeOptionalEmail(email);
    const resolvedUserName = await resolveUniqueUserName({
      userName,
      name,
      email: normalizedEmail,
    });

    const hashed = await bcrypt.hash(password, 10);

    const employee = await User.create({
      name,
      email: normalizedEmail,
      phone,
      userName: resolvedUserName,
      password: hashed,
      role: requestedRole,
      approvalStatus: "approved",
      approvedAt: new Date(),
      professional: extractProfessional(req.body),
      emergencyContact: toPlainObject(req.body.emergencyContact, {}),
      bank: toPlainObject(req.body.bank, {}),
      documents: toPlainArray(req.body.documents, []),
      profileImageUrl: sanitizeStoredImageUrl(req.body.profileImageUrl),
      profileImageFileName: req.body.profileImageFileName || "",
      dob: req.body.dob || null,
      gender: req.body.gender || "Not specified",
      nationality: req.body.nationality || "",
      addressLine: req.body.addressLine || "",
      city: req.body.city || "",
      state: req.body.state || "",
      postalCode: req.body.postalCode || "",
      bio: req.body.bio || "",
      skills: toPlainArray(req.body.skills, []),
    });

    res.status(201).json(toPublicUser(employee));
  } catch (err) {
    return handleAdminUserError(res, err);
  }
};

// GET all managers
const getManagers = async (req, res) => {
  try {
    const managers = await User.findAll({
      where: { role: { [Op.in]: MANAGER_LIKE_ROLES } },
      attributes: { exclude: ["password"] },
      order: [["createdAt", "DESC"]],
    });

    res.json(managers.map(toPublicUser));
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

// GET single manager by id
const getManagerById = async (req, res) => {
  try {
    const allowedRoles =
      normalizeRole(req.user?.role) === "master"
        ? MASTER_MANAGED_ROLES
        : MANAGER_LIKE_ROLES;
    const manager = await User.findOne({
      where: { id: req.params.id, role: { [Op.in]: allowedRoles } },
      attributes: { exclude: ["password"] },
    });

    if (!manager) return res.status(404).json({ message: "Manager not found" });
    res.json(toPublicUser(manager));
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

// UPDATE manager by id (Admin only)
const updateManager = async (req, res) => {
  try {
    const id = req.params.id;

    const allowed = [
      "name",
      "userName",
      "email",
      "phone",
      "dob",
      "gender",
      "nationality",
      "addressLine",
      "city",
      "state",
      "postalCode",
      "professional",
      "bank",
      "documents",
      "emergencyContact",
      "profileImageUrl",
      "profileImageFileName",
      "bio",
      "skills",
    ];

    const isMasterActor = normalizeRole(req.user?.role) === "master";
    const allowedTargetRoles = isMasterActor ? MASTER_MANAGED_ROLES : MANAGER_LIKE_ROLES;

    if (req.body.role !== undefined) {
      const nextRole = normalizeRole(req.body.role);

      if (!allowedTargetRoles.includes(nextRole)) {
        return res.status(400).json({
          message: `Invalid role. Allowed roles: ${allowedTargetRoles.join(", ")}`,
        });
      }

      if (!isAdminLikeRole(req.user?.role)) {
        return res.status(403).json({ message: "Only admins or masters can change leadership roles" });
      }
    }

    const manager = await User.findOne({
      where: { id, role: { [Op.in]: allowedTargetRoles } },
    });
    if (!manager) return res.status(404).json({ message: "Manager not found" });

    if (normalizeRole(manager.role) === "master" && !isAdminLikeRole(req.user?.role)) {
      return res.status(403).json({ message: "Only admins or masters can update master users" });
    }

    const update = {};
    for (const key of allowed) {
      if (req.body[key] !== undefined) update[key] = req.body[key];
    }

    if (req.body.profileImageUrl !== undefined) {
      const nextImage = sanitizeStoredImageUrl(req.body.profileImageUrl);
      if (nextImage || req.body.profileImageUrl === null) {
        update.profileImageUrl = nextImage;
      }
    }

    if (req.body.email !== undefined) {
      update.email = normalizeOptionalEmail(req.body.email);
    }

    if (req.body.userName !== undefined) {
      const requestedUserName = String(req.body.userName || "").trim();
      update.userName = requestedUserName
        ? await resolveUniqueUserName({
            userName: requestedUserName,
            name: req.body.name || manager.name,
            email: req.body.email !== undefined ? req.body.email : manager.email,
            excludeUserId: id,
          })
        : manager.userName;
    }

    if (
      req.body.professional !== undefined ||
      req.body.employeeId !== undefined ||
      req.body.designation !== undefined ||
      req.body.department !== undefined
    ) {
      update.professional = extractProfessional(req.body, manager.professional || {});
    }

    if (req.body.documents !== undefined) {
      update.documents = toPlainArray(req.body.documents, []);
    }

    if (req.body.bank !== undefined) {
      update.bank = toPlainObject(req.body.bank, {});
    }

    if (req.body.emergencyContact !== undefined) {
      update.emergencyContact = toPlainObject(req.body.emergencyContact, {});
    }

    if (req.body.skills !== undefined) {
      update.skills = toPlainArray(req.body.skills, []);
    }

    if (req.body.password && String(req.body.password).trim()) {
      update.password = await bcrypt.hash(req.body.password, 10);
    }

    if (req.body.role !== undefined) {
      update.role = normalizeRole(req.body.role);
    }

    await manager.update(update);
    clearCachedUser(id);

    const updated = await User.findByPk(id, { attributes: { exclude: ["password"] } });
    res.json(toPublicUser(updated));
  } catch (err) {
    return handleAdminUserError(res, err);
  }
};

// DELETE manager by id (Admin only)
const deleteManager = async (req, res) => {
  try {
    const id = String(req.params.id || "").trim();
    if (!id) {
      return res.status(400).json({ success: false, message: "Manager id is required" });
    }

    if (req.user && String(req.user._id) === String(id)) {
      return res.status(400).json({ success: false, message: "You can't delete your own account" });
    }

    const isMasterActor = normalizeRole(req.user?.role) === "master";
    const allowedTargetRoles = isMasterActor ? MASTER_MANAGED_ROLES : MANAGER_LIKE_ROLES;

    const targetUser = await User.findOne({
      where: { id, role: { [Op.in]: allowedTargetRoles } },
      attributes: ["id", "role"],
    });
    if (!targetUser) {
      return res.status(404).json({ success: false, message: "Manager not found" });
    }

    if (normalizeRole(targetUser.role) === "master" && !isAdminLikeRole(req.user?.role)) {
      return res.status(403).json({ success: false, message: "Only admins or masters can delete master users" });
    }

    const result = await deleteUserWithDependencies({ id, role: allowedTargetRoles });
    if (!result.deleted) {
      return res.status(404).json({ success: false, message: "Manager not found" });
    }

    return res.status(200).json({
      success: true,
      message: "Manager deleted successfully",
      data: { id },
    });
  } catch (err) {
    return handleDeleteUserError(res, err, "manager");
  }
};

// GET all employees
const getEmployees = async (req, res) => {
  try {
    const approvalStatus = normalizeApprovalStatus(req.query?.approvalStatus, "approved");
    const requestedStatus = String(req.query?.approvalStatus || "approved").trim().toLowerCase();
    const employmentStatusFilter = normalizeEmploymentStatusFilter(req.query?.employmentStatus, "active");
    const where = { role: "employee" };

    if (requestedStatus !== "all") {
      if (!["pending", "approved", ""].includes(requestedStatus)) {
        return res.status(400).json({ message: "approvalStatus must be pending, approved, or all" });
      }
      where.approvalStatus = approvalStatus;
    }

    const employees = await User.findAll({
      where,
      attributes: { exclude: ["password"] },
      order: [["createdAt", "DESC"]],
    });
    res.json(
      employees
        .filter((employee) => matchesEmploymentStatus(employee, employmentStatusFilter))
        .map(toPublicUser)
    );
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

const getDashboardUsersSummary = async (req, res) => {
  try {
    const [totalUsers, hiddenUsers] = await Promise.all([
      User.count({
        where: {
          role: { [Op.ne]: "master" },
        },
      }),
      User.findAll({
        where: { role: "master" },
        attributes: ["id"],
      }),
    ]);

    res.json({
      totalUsers,
      hiddenUserIds: hiddenUsers.map((user) => String(user.id || "")).filter(Boolean),
    });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

// GET single employee by id
const getEmployeeById = async (req, res) => {
  try {
    const employee = await User.findOne({
      where: { id: req.params.id, role: "employee" },
      attributes: { exclude: ["password"] },
    });
    if (!employee) return res.status(404).json({ message: "Employee not found" });
    res.json(toPublicUser(employee));
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

// UPDATE employee by id (Admin/Manager)
const updateEmployee = async (req, res) => {
  try {
    const id = req.params.id;

    const allowed = [
      "name",
      "userName",
      "email",
      "phone",
      "dob",
      "gender",
      "nationality",
      "addressLine",
      "city",
      "state",
      "postalCode",
      "professional",
      "bank",
      "documents",
      "emergencyContact",
      "profileImageUrl",
      "profileImageFileName",
      "bio",
      "skills",
    ];

    const employee = await User.findOne({ where: { id, role: "employee" } });
    if (!employee) return res.status(404).json({ message: "Employee not found" });

    const update = {};
    for (const key of allowed) {
      if (req.body[key] !== undefined) update[key] = req.body[key];
    }

    if (req.body.profileImageUrl !== undefined) {
      const nextImage = sanitizeStoredImageUrl(req.body.profileImageUrl);
      if (nextImage || req.body.profileImageUrl === null) {
        update.profileImageUrl = nextImage;
      }
    }

    if (req.body.email !== undefined) {
      update.email = normalizeOptionalEmail(req.body.email);
    }

    if (req.body.userName !== undefined) {
      const requestedUserName = String(req.body.userName || "").trim();
      update.userName = requestedUserName
        ? await resolveUniqueUserName({
            userName: requestedUserName,
            name: req.body.name || employee.name,
            email: req.body.email !== undefined ? req.body.email : employee.email,
            excludeUserId: id,
          })
        : employee.userName;
    }

    if (
      req.body.professional !== undefined ||
      req.body.employeeId !== undefined ||
      req.body.designation !== undefined ||
      req.body.department !== undefined
    ) {
      update.professional = extractProfessional(req.body, employee.professional || {});
    }

    if (req.body.documents !== undefined) {
      update.documents = toPlainArray(req.body.documents, []);
    }

    if (req.body.bank !== undefined) {
      update.bank = toPlainObject(req.body.bank, {});
    }

    if (req.body.emergencyContact !== undefined) {
      update.emergencyContact = toPlainObject(req.body.emergencyContact, {});
    }

    if (req.body.skills !== undefined) {
      update.skills = toPlainArray(req.body.skills, []);
    }

    if (req.body.password && String(req.body.password).trim()) {
      update.password = await bcrypt.hash(req.body.password, 10);
    }

    if (req.body.role !== undefined) {
      const nextRole = normalizeRole(req.body.role);
      if (!STAFF_ACCOUNT_ROLES.includes(nextRole)) {
        return res.status(400).json({ message: "Invalid role. Allowed roles: employee, manager, master" });
      }

      if (nextRole === "manager" || nextRole === "master") {
        const actorRole = normalizeRole(req.user?.role);
        if (!isAdminLikeRole(actorRole)) {
          return res.status(403).json({ message: `Only admins or masters can convert employee to ${nextRole}` });
        }
      }

      update.role = nextRole;
    }

    if (req.body.approvalStatus !== undefined) {
      const actorRole = normalizeRole(req.user?.role);
      if (!isAdminLikeRole(actorRole)) {
        return res.status(403).json({ message: "Only admins or masters can change employee access approval" });
      }

      const nextApprovalStatus = normalizeApprovalStatus(req.body.approvalStatus, "approved");
      update.approvalStatus = nextApprovalStatus;
      update.approvedAt = nextApprovalStatus === "approved" ? new Date() : null;
    }

    await employee.update(update);
    clearCachedUser(id);

    const updated = await User.findByPk(id, { attributes: { exclude: ["password"] } });
    res.json(toPublicUser(updated));
  } catch (err) {
    return handleAdminUserError(res, err);
  }
};

const getRolePermissionUsers = async (req, res) => {
  try {
    const users = await User.findAll({
      attributes: { exclude: ["password"] },
      order: [["name", "ASC"]],
    });

    res.json(users.map(toPublicUser));
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

const updateUserRolePermissions = async (req, res) => {
  try {
    const id = String(req.params.id || "").trim();
    if (!id) {
      return res.status(400).json({ message: "User id is required" });
    }

    const rolePermissions = toPlainObject(req.body?.rolePermissions, null);
    if (!rolePermissions) {
      return res.status(400).json({ message: "rolePermissions object is required" });
    }

    const user = await User.findByPk(id);
    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    const professional = toPlainObject(user.professional, {});
    await user.update({
      professional: {
        ...professional,
        rolePermissions,
      },
    });

    clearCachedUser(id);

    const updatedUser = await User.findByPk(id, {
      attributes: { exclude: ["password"] },
    });

    return res.json({
      message: "User role permissions updated successfully",
      user: toPublicUser(updatedUser),
    });
  } catch (err) {
    return handleAdminUserError(res, err);
  }
};

const getPendingEmployeeAccess = async (req, res) => {
  try {
    const employees = await User.findAll({
      where: { role: "employee", approvalStatus: "pending" },
      attributes: { exclude: ["password"] },
      order: [["createdAt", "DESC"]],
    });

    res.json(employees.map(toPublicUser));
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

const approveEmployeeAccess = async (req, res) => {
  try {
    const employee = await User.findOne({
      where: { id: req.params.id, role: "employee" },
    });

    if (!employee) {
      return res.status(404).json({ message: "Employee not found" });
    }

    await employee.update({
      approvalStatus: "approved",
      approvedAt: new Date(),
    });

    res.json({
      message: "Employee access approved successfully",
      employee: toPublicUser(employee),
    });
  } catch (err) {
    return handleAdminUserError(res, err);
  }
};

// DELETE employee by id (Admin/Manager)
const deleteEmployee = async (req, res) => {
  try {
    const id = String(req.params.id || "").trim();
    if (!id) {
      return res.status(400).json({ success: false, message: "Employee id is required" });
    }

    if (req.user && String(req.user._id) === String(id)) {
      return res.status(400).json({ success: false, message: "You can't delete your own account" });
    }

    const result = await deleteUserWithDependencies({ id, role: "employee" });
    if (!result.deleted) {
      return res.status(404).json({ success: false, message: "Employee not found" });
    }

    return res.status(200).json({
      success: true,
      message: "Employee deleted successfully",
      data: { id },
    });
  } catch (err) {
    return handleDeleteUserError(res, err, "employee");
  }
};

// PATCH role-permission templates (Admin / Master only)
const saveRolePermissionTemplates = async (req, res) => {
  const actorId = String(req.user?._id || req.user?.id || "").trim();
  const actorRole = String(req.user?.role || "").trim();

  console.log(
    `[role-permissions/templates] PATCH request — userId=${actorId} role=${actorRole}`
  );

  try {
    const rolePermissionTemplates = req.body?.rolePermissionTemplates;

    if (
      !rolePermissionTemplates ||
      typeof rolePermissionTemplates !== "object" ||
      Array.isArray(rolePermissionTemplates)
    ) {
      console.warn(
        `[role-permissions/templates] Invalid payload from userId=${actorId}:`,
        typeof rolePermissionTemplates
      );
      return res.status(400).json({
        message: "Invalid Payload",
        detail: "rolePermissionTemplates must be a non-null object",
      });
    }

    const admin = await User.findByPk(actorId);

    if (!admin) {
      console.error(
        `[role-permissions/templates] Template Not Found — userId=${actorId} not in DB`
      );
      return res.status(404).json({
        message: "Template Not Found",
        detail: "Admin user record does not exist",
      });
    }

    if (!isAdminLikeRole(admin.role)) {
      console.warn(
        `[role-permissions/templates] Permission Denied — userId=${actorId} role=${admin.role}`
      );
      return res.status(403).json({
        message: "Permission Denied",
        detail: "Only admin or master users can manage role permission templates",
      });
    }

    const existingProfessional = toPlainObject(admin.professional, {});
    await admin.update({
      professional: {
        ...existingProfessional,
        rolePermissionTemplates,
      },
    });

    clearCachedUser(actorId);

    const updated = await User.findByPk(actorId, {
      attributes: { exclude: ["password"] },
    });

    console.log(
      `[role-permissions/templates] PATCH success — userId=${actorId}`
    );

    return res.json({
      message: "Role permission templates saved successfully",
      user: toPublicUser(updated),
    });
  } catch (err) {
    console.error(
      `[role-permissions/templates] PATCH error — userId=${actorId}:`,
      err
    );
    return res.status(500).json({
      message: "Database Error",
      detail: err?.message || "Failed to save role permission templates",
    });
  }
};

// GET admin profile (Admin only)
const getAdminProfile = async (req, res) => {
  try {
    const admin = await User.findByPk(req.user._id, { attributes: { exclude: ["password"] } });
    if (!admin) return res.status(404).json({ message: "Admin not found" });
    if (!isAdminLikeRole(admin.role)) return res.status(403).json({ message: "Admin only" });
    res.json({ user: toPublicUser(admin) });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

// UPDATE admin profile (Admin only)
const updateAdminProfile = async (req, res) => {
  try {
    const adminId = req.user._id;

    const admin = await User.findByPk(adminId);
    if (!admin) return res.status(404).json({ message: "Admin not found" });
    if (!isAdminLikeRole(admin.role)) return res.status(403).json({ message: "Admin only" });

    const allowed = [
      "name",
      "userName",
      "email",
      "phone",
      "dob",
      "gender",
      "city",
      "state",
      "nationality",
      "addressLine",
      "postalCode",
      "professional",
      "profileImageUrl",
      "profileImageFileName",
      "bio",
      "skills",
    ];

    const update = {};
    for (const key of allowed) {
      if (req.body[key] !== undefined) update[key] = req.body[key];
    }

    if (req.body.profileImageUrl !== undefined) {
      const nextImage = sanitizeStoredImageUrl(req.body.profileImageUrl);
      if (nextImage || req.body.profileImageUrl === null) {
        update.profileImageUrl = nextImage;
      }
    }

    if (req.body.email !== undefined) {
      update.email = normalizeOptionalEmail(req.body.email);
    }

    if (
      req.body.professional !== undefined ||
      req.body.employeeId !== undefined ||
      req.body.designation !== undefined ||
      req.body.department !== undefined
    ) {
      const existingProfessional = toPlainObject(admin.professional, {});
      const mergedProfessional = extractProfessional(req.body, existingProfessional);
      update.professional = {
        ...existingProfessional,
        ...mergedProfessional,
        designation: mergedProfessional.designation || existingProfessional.designation || "",
      };
    }

    await admin.update(update);
    clearCachedUser(adminId);

    const updated = await User.findByPk(adminId, { attributes: { exclude: ["password"] } });
    res.json({ message: "Profile updated", user: toPublicUser(updated) });
  } catch (err) {
    return handleAdminUserError(res, err);
  }
};

// CHANGE admin password (Admin only)
const changeAdminPassword = async (req, res) => {
  try {
    const adminId = req.user._id;
    const { currentPassword, newPassword, confirmNewPassword } = req.body;

    if (!currentPassword || !newPassword || !confirmNewPassword) {
      return res.status(400).json({
        message: "currentPassword, newPassword, confirmNewPassword are required",
      });
    }

    if (newPassword !== confirmNewPassword) {
      return res.status(400).json({ message: "New passwords do not match" });
    }

    if (String(newPassword).length < 6) {
      return res.status(400).json({ message: "New password must be at least 6 characters" });
    }

    const admin = await User.findByPk(adminId);
    if (!admin) return res.status(404).json({ message: "Admin not found" });
    if (!isAdminLikeRole(admin.role)) return res.status(403).json({ message: "Admin only" });

    const ok = await bcrypt.compare(currentPassword, admin.password);
    if (!ok) return res.status(400).json({ message: "Current password is incorrect" });

    await admin.update({ password: await bcrypt.hash(newPassword, 10) });
    clearCachedUser(adminId);

    res.json({ message: "Password changed successfully" });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

module.exports = {
  addManager,
  addEmployee,

  getManagers,
  getManagerById,
  updateManager,
  deleteManager,

  getEmployees,
  getDashboardUsersSummary,
  getRolePermissionUsers,
  updateUserRolePermissions,
  getEmployeeById,
  updateEmployee,
  deleteEmployee,
  getPendingEmployeeAccess,
  approveEmployeeAccess,

  getAdminProfile,
  updateAdminProfile,
  changeAdminPassword,
  saveRolePermissionTemplates,
};

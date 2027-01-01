const User = require("../models/User");
const { toPublicUser } = require("../utils/userNormalizer");
const { matchesEmploymentStatus } = require("../utils/employmentStatus");

const parseProfessional = (value) => {
  if (value && typeof value === "object" && !Array.isArray(value)) return value;
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch (_) {
      return {};
    }
  }
  return {};
};

const normalizeValue = (value) => String(value || "").trim().toLowerCase();

const getDesignation = (user) =>
  normalizeValue(
    parseProfessional(user?.professional)?.designation ||
      user?.designation ||
      ""
  );

const getDepartment = (user) =>
  normalizeValue(
    parseProfessional(user?.professional)?.department ||
      parseProfessional(user?.professional)?.teamName ||
      user?.department ||
      ""
  );

const pickUser = (u) => {
  const normalized = toPublicUser(u);
  const professional = parseProfessional(normalized?.professional);
  const address = [normalized?.addressLine, normalized?.city, normalized?.state]
    .map((value) => String(value || "").trim())
    .filter(Boolean)
    .join(", ");

  return {
    _id: normalized._id,
    id: normalized.id,
    name: normalized.name,
    email: normalized.email,
    phone: normalized.phone || "",
    role: normalized.role,
    employeeId: normalized.employeeId || professional?.employeeId || "",
    designation: professional?.designation || "",
    teamName: professional?.teamName || "",
    department:
      Array.isArray(professional?.departments) && professional.departments.length > 0
        ? professional.departments.join(", ")
        : professional?.department || "",
    departments:
      Array.isArray(professional?.departments) && professional.departments.length > 0
        ? professional.departments
        : professional?.department
          ? [professional.department]
          : [],
    reportingManager: professional?.reportingManager || "",
    joiningDate: professional?.joiningDate || null,
    workLocation: professional?.workLocation || "",
    gender: normalized.gender || "",
    dob: normalized.dob || null,
    bio: normalized.bio || "",
    address,
    profileImageUrl: normalized.profileImageUrl || "",
    profilePicture: normalized.profilePicture || "",
    profileImageFileName: normalized.profileImageFileName || "",
    profileImageVersion: normalized.profileImageVersion || null,
    updatedAt: normalized.updatedAt || null,
  };
};

const isCEO = (u) => {
  const role = normalizeValue(u?.role);
  return getDesignation(u).includes("ceo") || role === "admin";
};

const isHRDepartmentUser = (u) => {
  const department = getDepartment(u);
  return (
    department === "hr" ||
    department.includes("human resource") ||
    department.includes("human resources")
  );
};

const isHRProfile = (u) => {
  const role = normalizeValue(u?.role);
  const designation = getDesignation(u);
  const isHRManagerDesignation =
    designation === "hr manager" ||
    (designation.includes("hr") && designation.includes("manager"));
  const isHRPartnerDesignation =
    designation === "hr partner" ||
    (designation.includes("hr") && designation.includes("partner"));

  return (
    role === "hr" ||
    role.includes("hr") ||
    isHRDepartmentUser(u) ||
    isHRManagerDesignation ||
    isHRPartnerDesignation ||
    designation.includes("human resource") ||
    designation.includes("human resources") ||
    designation.startsWith("hr")
  );
};

const getHRProfilePriority = (u) => {
  const role = normalizeValue(u?.role);
  const designation = getDesignation(u);
  let score = 0;

  if (role === "hr" || role.includes("hr")) score += 100;
  if (isHRDepartmentUser(u)) score += 40;
  if (designation === "hr manager") score += 30;
  if (designation === "hr partner") score += 28;
  if (designation.includes("manager")) score += 20;
  if (designation.includes("partner")) score += 18;
  if (designation.includes("director") || designation.includes("head")) score += 16;
  if (designation.includes("lead")) score += 14;
  if (designation.includes("executive")) score += 12;
  if (designation.includes("generalist")) score += 10;
  if (designation.includes("hr")) score += 8;

  return score;
};

const isManager = (u) => {
  const designation = getDesignation(u);
  return (
    designation.includes("manager") &&
    !designation.includes("hr") &&
    !designation.includes("ceo")
  );
};

// ✅ GET /api/hierarchy/overview
const hierarchyOverview = async (req, res) => {
  try {
    const users = (await User.findAll({
      attributes: [
        "id",
        "name",
        "email",
        "phone",
        "dob",
        "gender",
        "bio",
        "addressLine",
        "city",
        "state",
        "role",
        "professional",
        "profileImageUrl",
        "profileImageFileName",
        "updatedAt",
      ],
      order: [["name", "ASC"]],
    }))
      .map((x) => x.toJSON())
      .filter((user) => matchesEmploymentStatus(user, "active"));

    // ---- Top roles (for employee view only) ----
    const ceo = users.find(isCEO) || null;
    const hrManager =
      users
        .filter((user) => !isCEO(user) && isHRProfile(user))
        .sort((left, right) => {
          const priorityDiff =
            getHRProfilePriority(right) - getHRProfilePriority(left);
          if (priorityDiff !== 0) {
            return priorityDiff;
          }

          return String(left?.name || "").localeCompare(
            String(right?.name || "")
          );
        })[0] || null;

    // managers list without duplicating CEO/admin or HR manager in lower levels
    const managers = users.filter(
      (u) =>
        (u.role === "manager" || isManager(u)) &&
        !isCEO(u) &&
        !isHRProfile(u)
    );

    // group employees by teamName (separating Admin staff into "Admin" team)
    const employees = users.filter((u) => u.role === "employee");

    const isAdminStaff = (u) => {
      const designation = getDesignation(u);
      const department = getDepartment(u);
      return (
        department === "admin" ||
        department === "administration" ||
        designation.includes("admin")
      );
    };

    const getMemberHierarchyRank = (member) => {
      const designation = normalizeValue(member?.designation);
      if (designation.includes("team leader") && !designation.includes("assistant")) {
        return 1;
      }
      if (designation.includes("assistant team leader") || (designation.includes("assistant") && designation.includes("leader"))) {
        return 2;
      }
      return 3;
    };

    const teamsMap = new Map();
    for (const e of employees) {
      const professional = parseProfessional(e?.professional);
      const teamName = isAdminStaff(e)
        ? "Admin"
        : professional?.teamName || professional?.department || "Unassigned";
      if (!teamsMap.has(teamName)) teamsMap.set(teamName, []);
      teamsMap.get(teamName).push(pickUser(e));
    }

    for (const [, members] of teamsMap.entries()) {
      members.sort((a, b) => {
        const rankDiff = getMemberHierarchyRank(a) - getMemberHierarchyRank(b);
        if (rankDiff !== 0) return rankDiff;
        return String(a?.name || "").localeCompare(String(b?.name || ""));
      });
    }

    const managerNamesByTeamKey = new Map();
    const addManagerForKey = (rawKey, name) => {
      const key = String(rawKey || "").trim().toLowerCase();
      if (!key || !name) return;
      if (!managerNamesByTeamKey.has(key)) {
        managerNamesByTeamKey.set(key, []);
      }
      const list = managerNamesByTeamKey.get(key);
      if (!list.includes(name)) {
        list.push(name);
      }
    };

    managers.forEach((manager) => {
      const professional = parseProfessional(manager?.professional);
      const deptList = Array.isArray(professional?.departments)
        ? professional.departments
        : [];
      const keys = [
        ...deptList,
        professional?.department,
        professional?.teamName,
        manager?.department,
      ];
      keys.forEach((k) => {
        const normalized = String(k || "").trim().toLowerCase();
        if (!normalized) return;
        addManagerForKey(normalized, manager.name);
        if (normalized === "complaints") addManagerForKey("compliance", manager.name);
        if (normalized === "compliance") addManagerForKey("complaints", manager.name);
        if (normalized === "administration") addManagerForKey("admin", manager.name);
        if (normalized === "admin") addManagerForKey("administration", manager.name);
      });
    });

    if (hrManager?.name && !managerNamesByTeamKey.has("hr")) {
      addManagerForKey("hr", hrManager.name);
    }

    const teams = Array.from(teamsMap.entries())
      .map(([teamName, members]) => {
        const teamKey = String(teamName || "")
          .trim()
          .toLowerCase();
        const directManagers = managerNamesByTeamKey.get(teamKey) || [];
        const fallbackReportingManagers =
          directManagers.length === 0
            ? [...new Set(members.map((m) => String(m?.reportingManager || "").trim()).filter(Boolean))]
            : [];
        const managedBy = [...directManagers, ...fallbackReportingManagers].join(", ");

        return {
          teamName,
          members,
          membersCount: members.length,
          managedBy,
        };
      })
      .sort((a, b) => a.teamName.localeCompare(b.teamName));

    const hierarchyLevels =
      1 +
      (hrManager ? 1 : 0) +
      (managers.length > 0 ? 1 : 0) +
      (employees.length > 0 ? 1 : 0);

    const managementIds = new Set();
    managers.forEach((u) => managementIds.add(u.id));
    if (ceo?.id) managementIds.add(ceo.id);
    if (hrManager?.id) managementIds.add(hrManager.id);

    const summary = {
      totalEmployees: employees.length,
      management: managementIds.size,
      teams: teams.length,
      hierarchyLevels,
    };

    res.set("Cache-Control", "no-store");

    return res.json({
      view: req.user?.role === "employee" ? "employee_full" : "management_full",
      cards: {
        ceo: ceo ? pickUser(ceo) : null,
        hrManager: hrManager ? pickUser(hrManager) : null,
        managers: managers.map(pickUser),
      },
      teams,
      summary,
    });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

const getTodayMonthDay = () => {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: process.env.APP_TIMEZONE || "Asia/Colombo",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  return {
    month: Number(parts.find((p) => p.type === "month")?.value || 0),
    day: Number(parts.find((p) => p.type === "day")?.value || 0),
  };
};

const getDobMonthDay = (dobValue) => {
  if (!dobValue) return null;
  const raw = String(dobValue).trim();
  const ymd = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (ymd) {
    return { month: Number(ymd[2]), day: Number(ymd[3]) };
  }
  const parsed = new Date(dobValue);
  if (Number.isNaN(parsed.getTime())) return null;
  return { month: parsed.getMonth() + 1, day: parsed.getDate() };
};

const birthdaysToday = async (_req, res) => {
  try {
    const today = getTodayMonthDay();
    const users = await User.findAll({
      attributes: [
        "id",
        "name",
        "userName",
        "role",
        "dob",
        "professional",
        "profileImageUrl",
      ],
      order: [["name", "ASC"]],
    });

    const birthdays = users
      .map((u) => toPublicUser(u))
      .filter((u) => matchesEmploymentStatus(u, "active"))
      .filter((u) => {
        const dob = getDobMonthDay(u.dob);
        return dob && dob.month === today.month && dob.day === today.day;
      })
      .map((u) => {
        const prof = parseProfessional(u.professional);
        return {
          id: u.id,
          name: u.name || u.userName || "Team Member",
          userName: u.userName || "",
          role: u.role || "employee",
          department: prof?.department || "",
          designation: prof?.designation || "",
          profileImageUrl: u.profileImageUrl || "",
        };
      });

    res.set("Cache-Control", "no-store");
    return res.json({ birthdays });
  } catch (err) {
    return res.status(500).json({ message: err.message });
  }
};

const staffAvatars = async (_req, res) => {
  try {
    const users = await User.findAll({
      attributes: ["id", "name", "role", "professional", "profileImageUrl"],
      order: [["name", "ASC"]],
    });

    const staff = users
      .map((u) => toPublicUser(u))
      .filter((u) => matchesEmploymentStatus(u, "active"))
      .filter((u) => String(u.profileImageUrl || "").trim() !== "")
      .map((u) => ({
        id: u.id,
        name: u.name || "Staff",
        role: u.role || "employee",
        profileImageUrl: u.profileImageUrl,
      }));

    res.set("Cache-Control", "no-store");
    return res.json({ staff });
  } catch (err) {
    return res.status(500).json({ message: err.message });
  }
};

module.exports = { hierarchyOverview, birthdaysToday, staffAvatars };

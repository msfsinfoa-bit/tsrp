
require("dotenv").config();

const express = require("express");
const session = require("express-session");
const http = require("http");
const axios = require("axios");
const crypto = require("crypto");
const { Server } = require("socket.io");

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const PORT = Number(process.env.PORT) || 3000;

const E = process.env;

const DEPARTMENTS = {
    leo: {
        name: "Law Enforcement",
        short: "LEO",
        role: E.LEO_ROLE_ID
    },
    fire: {
        name: "Fire & Rescue",
        short: "FIRE",
        role: E.FIRE_RESCUE_ROLE_ID
    },
    communications: {
        name: "Texas Communications",
        short: "DISPATCH",
        role: E.COMMUNICATIONS_ROLE_ID
    }
};

const STAFF_ROLE_ID = E.STAFF_ROLE_ID;
const GUILD_ID = E.DISCORD_GUILD_ID;

const sessionMiddleware = session({
    name: "texas.sid",
    secret: E.SESSION_SECRET || "CHANGE_THIS_SECRET",
    resave: false,
    saveUninitialized: false,
    cookie: {
        httpOnly: true,
        secure: E.NODE_ENV === "production",
        sameSite: "lax",
        maxAge: 1000 * 60 * 60 * 24
    }
});

app.use(express.json({ limit: "1mb" }));
app.use(sessionMiddleware);

io.engine.use(sessionMiddleware);

const requireLogin = (req, res, next) => {
    if (!req.session.user) {
        return res.status(401).json({ error: "Please login first." });
    }
    next();
};

const requireStaff = (req, res, next) => {
    if (!req.session.user) {
        return res.status(401).json({ error: "Not logged in." });
    }

    if (!req.session.user.isStaff) {
        return res.status(403).json({ error: "Staff access required." });
    }

    next();
};

const getDepartment = (user) => {
    if (!user || !user.roles) return null;

    for (const [key, department] of Object.entries(DEPARTMENTS)) {
        if (department.role && user.roles.includes(department.role)) {
            return key;
        }
    }

    return null;
};

const requireDepartment = (req, res, next) => {
    const department = getDepartment(req.session.user);

    if (!department) {
        return res.status(403).json({
            error: "You do not have a department role."
        });
    }

    req.department = department;
    next();
};

const escapeHTML = (value) => String(value ?? "")
    .replace(/[&<>"']/g, char => ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#039;"
    })[char]);

// ==========================================
// DISCORD OAUTH2
// ==========================================

app.get("/auth/discord", (req, res) => {
    if (!E.DISCORD_CLIENT_ID || !E.DISCORD_CLIENT_SECRET) {
        return res.status(500).send("Discord OAuth2 is not configured.");
    }

    const state = crypto.randomBytes(24).toString("hex");
    req.session.oauthState = state;

    const params = new URLSearchParams({
        client_id: E.DISCORD_CLIENT_ID,
        redirect_uri: E.DISCORD_CALLBACK_URL,
        response_type: "code",
        scope: "identify",
        state
    });

    res.redirect(
        "https://discord.com/oauth2/authorize?" + params.toString()
    );
});

app.get("/auth/discord/callback", async (req, res) => {
    try {
        const { code, state } = req.query;

        if (!code || !state || state !== req.session.oauthState) {
            return res.status(400).send("Invalid login request.");
        }

        delete req.session.oauthState;

        const tokenResponse = await axios.post(
            "https://discord.com/api/oauth2/token",
            new URLSearchParams({
                client_id: E.DISCORD_CLIENT_ID,
                client_secret: E.DISCORD_CLIENT_SECRET,
                grant_type: "authorization_code",
                code,
                redirect_uri: E.DISCORD_CALLBACK_URL
            }),
            {
                headers: {
                    "Content-Type": "application/x-www-form-urlencoded"
                }
            }
        );

        const accessToken = tokenResponse.data.access_token;

        const userResponse = await axios.get(
            "https://discord.com/api/users/@me",
            {
                headers: {
                    Authorization: `Bearer ${accessToken}`
                }
            }
        );

        const discordUser = userResponse.data;

        if (!E.DISCORD_BOT_TOKEN || !GUILD_ID) {
            return res.status(500).send(
                "The Discord bot token or server ID is missing."
            );
        }

        // Verify actual server membership using the bot.
        const memberResponse = await axios.get(
            `https://discord.com/api/v10/guilds/${GUILD_ID}/members/${discordUser.id}`,
            {
                headers: {
                    Authorization: `Bot ${E.DISCORD_BOT_TOKEN}`
                }
            }
        );

        const roles = memberResponse.data.roles || [];

        const department = getDepartment({ roles });

        const isStaff = STAFF_ROLE_ID
            ? roles.includes(STAFF_ROLE_ID)
            : false;

        const avatar = discordUser.avatar
            ? `https://cdn.discordapp.com/avatars/${discordUser.id}/${discordUser.avatar}.png?size=256`
            : `https://cdn.discordapp.com/embed/avatars/0.png`;

        req.session.user = {
            id: discordUser.id,
            username: discordUser.username,
            globalName: discordUser.global_name || discordUser.username,
            avatar,
            roles,
            department,
            isStaff
        };

        req.session.save(err => {
            if (err) {
                console.error(err);
                return res.status(500).send("Unable to create login session.");
            }

            res.redirect("/");
        });

    } catch (error) {
        console.error(
            "Discord login error:",
            error.response?.data || error.message
        );

        if (error.response?.status === 404) {
            return res.status(403).send(
                "You must join the Texas State Roleplay Discord server first."
            );
        }

        res.status(500).send(
            "Discord login failed. Please try again."
        );
    }
});

app.get("/auth/logout", (req, res) => {
    req.session.destroy(() => {
        res.clearCookie("texas.sid");
        res.redirect("/");
    });
});

// ==========================================
// WEBSITE SETTINGS
// ==========================================

let websiteSettings = {
    theme: E.WEBSITE_THEME || "christmas",
    maintenance: E.MAINTENANCE_MODE === "true",
    announcement: {
        active: false,
        title: "",
        message: ""
    }
};

let units = [];
let calls = [];
let radioMessages = [];

let activityLogs = [];

const logActivity = (type, user, details) => {
    activityLogs.unshift({
        id: crypto.randomUUID(),
        type,
        user: user?.globalName || "System",
        details,
        timestamp: new Date().toISOString()
    });

    activityLogs = activityLogs.slice(0, 500);
};

// ==========================================
// MAINTENANCE MODE
// ==========================================

app.use((req, res, next) => {
    if (
        websiteSettings.maintenance &&
        !req.session.user?.isStaff &&
        req.path !== "/auth/discord" &&
        req.path !== "/auth/discord/callback" &&
        req.path !== "/auth/logout" &&
        req.path !== "/health"
    ) {
        return res.status(503).send(`
            <!DOCTYPE html>
            <html>
            <head>
                <meta name="viewport" content="width=device-width, initial-scale=1">
                <title>Maintenance | Texas State Roleplay</title>
                <style>
                    body {
                        background:#090d14;
                        color:white;
                        font-family:Arial;
                        display:grid;
                        place-items:center;
                        height:100vh;
                        text-align:center;
                    }
                    h1 { font-size:42px; }
                    p { color:#aab3c3; }
                </style>
            </head>
            <body>
                <div>
                    <h1>❄️ Under Maintenance</h1>
                    <p>Texas State Roleplay is currently being updated.</p>
                    <p>Please check back shortly.</p>
                </div>
            </body>
            </html>
        `);
    }

    next();
});

// ==========================================
// ER:LC API
// ==========================================

async function erlcRequest(endpoint) {
    if (!E.ERLC_API_KEY) {
        throw new Error("ERLC_API_KEY is missing.");
    }

    const response = await axios.get(
        `https://api.policeroleplay.community/v1/${endpoint}`,
        {
            headers: {
                "Server-Key": E.ERLC_API_KEY
            },
            timeout: 10000
        }
    );

    return response.data;
}

app.get("/api/server", async (req, res) => {
    try {
        const data = await erlcRequest("server");
        res.json(data);
    } catch (error) {
        res.status(503).json({
            error: "ER:LC server information unavailable."
        });
    }
});

app.get("/api/players", async (req, res) => {
    try {
        const data = await erlcRequest("players");
        res.json(data);
    } catch {
        res.status(503).json({ error: "Players unavailable." });
    }
});

app.get("/api/staff/erlc/:type", requireStaff, async (req, res) => {
    const allowed = [
        "players",
        "queue",
        "killlogs",
        "commandlogs",
        "joinlogs",
        "modcalls"
    ];

    if (!allowed.includes(req.params.type)) {
        return res.status(400).json({ error: "Invalid log type." });
    }

    try {
        const data = await erlcRequest(req.params.type);
        res.json(data);
    } catch (error) {
        res.status(503).json({
            error: "Unable to retrieve ER:LC information."
        });
    }
});

// ==========================================
// USER INFORMATION
// ==========================================

app.get("/api/me", (req, res) => {
    res.json({
        user: req.session.user || null,
        settings: {
            theme: websiteSettings.theme,
            maintenance: websiteSettings.maintenance,
            announcement: websiteSettings.announcement
        }
    });
});

app.get("/api/departments", (req, res) => {
    res.json(
        Object.entries(DEPARTMENTS).map(([id, department]) => ({
            id,
            name: department.name,
            short: department.short
        }))
    );
});

// ==========================================
// CAD UNITS
// ==========================================

app.get("/api/cad/units", requireLogin, requireDepartment, (req, res) => {
    res.json(units.filter(unit => unit.department === req.department));
});

app.post("/api/cad/signin", requireLogin, requireDepartment, (req, res) => {
    const callsign = String(req.body.callsign || "").trim();

    if (!callsign || callsign.length > 20) {
        return res.status(400).json({ error: "Invalid callsign." });
    }

    if (units.some(unit => unit.userId === req.session.user.id)) {
        return res.status(409).json({
            error: "You are already signed in."
        });
    }

    const unit = {
        id: crypto.randomUUID(),
        userId: req.session.user.id,
        username: req.session.user.globalName,
        callsign,
        department: req.department,
        status: "Available",
        joined: new Date().toISOString()
    };

    units.push(unit);

    logActivity("UNIT SIGN IN", req.session.user, callsign);

    io.to(`department:${req.department}`).emit("units:update", units);

    res.json({ success: true, unit });
});

app.post("/api/cad/signout", requireLogin, (req, res) => {
    const oldUnits = units.length;

    units = units.filter(unit => unit.userId !== req.session.user.id);

    if (oldUnits !== units.length) {
        logActivity("UNIT SIGN OUT", req.session.user, "Signed out");
        io.emit("units:update", units);
    }

    res.json({ success: true });
});

app.post("/api/cad/status", requireLogin, requireDepartment, (req, res) => {
    const allowed = [
        "Available",
        "En Route",
        "On Scene",
        "Busy",
        "Out of Service"
    ];

    const status = String(req.body.status || "");

    if (!allowed.includes(status)) {
        return res.status(400).json({ error: "Invalid status." });
    }

    const unit = units.find(u => u.userId === req.session.user.id);

    if (!unit) {
        return res.status(404).json({ error: "Unit not found." });
    }

    unit.status = status;

    logActivity("UNIT STATUS", req.session.user, status);

    io.emit("units:update", units);

    res.json({ success: true, unit });
});

// ==========================================
// DISPATCH CALLS
// ==========================================

app.get("/api/cad/calls", requireLogin, requireDepartment, (req, res) => {
    res.json(calls);
});

app.post("/api/cad/calls", requireLogin, (req, res) => {
    const department = getDepartment(req.session.user);

    if (!department) {
        return res.status(403).json({ error: "Department access required." });
    }

    if (
        department !== "communications" &&
        !req.session.user.isStaff
    ) {
        return res.status(403).json({
            error: "Only dispatchers and staff can create calls."
        });
    }

    const title = String(req.body.title || "").trim();
    const location = String(req.body.location || "").trim();
    const description = String(req.body.description || "").trim();

    if (!title || !location || title.length > 100 || location.length > 150) {
        return res.status(400).json({ error: "Invalid call information." });
    }

    const call = {
        id: crypto.randomUUID(),
        title,
        location,
        description: description.slice(0, 1000),
        status: "Pending",
        createdBy: req.session.user.globalName,
        assignedUnits: [],
        timestamp: new Date().toISOString()
    };

    calls.unshift(call);

    logActivity("NEW CALL", req.session.user, title);

    io.emit("calls:update", calls);

    res.json({ success: true, call });
});

app.post("/api/cad/calls/:id/assign", requireLogin, (req, res) => {
    const department = getDepartment(req.session.user);

    if (department !== "communications" && !req.session.user.isStaff) {
        return res.status(403).json({ error: "Dispatch access required." });
    }

    const call = calls.find(c => c.id === req.params.id);

    if (!call) {
        return res.status(404).json({ error: "Call not found." });
    }

    const unitId = String(req.body.unitId || "");
    const unit = units.find(u => u.id === unitId);

    if (!unit) {
        return res.status(404).json({ error: "Unit not found." });
    }

    if (!call.assignedUnits.includes(unitId)) {
        call.assignedUnits.push(unitId);
    }

    call.status = "Dispatched";

    io.emit("calls:update", calls);

    res.json({ success: true, call });
});

app.post("/api/cad/calls/:id/close", requireLogin, (req, res) => {
    const department = getDepartment(req.session.user);

    if (department !== "communications" && !req.session.user.isStaff) {
        return res.status(403).json({ error: "Dispatch access required." });
    }

    const call = calls.find(c => c.id === req.params.id);

    if (!call) {
        return res.status(404).json({ error: "Call not found." });
    }

    call.status = "Closed";
    call.closedAt = new Date().toISOString();

    io.emit("calls:update", calls);

    res.json({ success: true });
});

// ==========================================
// RADIO MESSAGES
// ==========================================

app.get("/api/cad/radio", requireLogin, requireDepartment, (req, res) => {
    res.json(radioMessages.slice(0, 100));
});

app.post("/api/cad/radio", requireLogin, requireDepartment, (req, res) => {
    const message = String(req.body.message || "").trim();

    if (!message || message.length > 500) {
        return res.status(400).json({ error: "Invalid message." });
    }

    const unit = units.find(u => u.userId === req.session.user.id);

    if (!unit && req.department !== "communications") {
        return res.status(403).json({
            error: "Sign in as a unit before using the radio."
        });
    }

    const radioMessage = {
        id: crypto.randomUUID(),
        username: req.session.user.globalName,
        callsign: unit?.callsign || "DISPATCH",
        department: req.department,
        message,
        timestamp: new Date().toISOString()
    };

    radioMessages.unshift(radioMessage);
    radioMessages = radioMessages.slice(0, 200);

    io.emit("radio:new", radioMessage);

    res.json({ success: true, message: radioMessage });
});

// ==========================================
// STAFF DASHBOARD
// ==========================================

app.get("/api/staff/activity", requireStaff, (req, res) => {
    res.json(activityLogs);
});

app.get("/api/staff/settings", requireStaff, (req, res) => {
    res.json(websiteSettings);
});

app.post("/api/staff/settings", requireStaff, (req, res) => {
    const { theme, maintenance, announcement } = req.body;

    if (theme && !["christmas", "dark", "light"].includes(theme)) {
        return res.status(400).json({ error: "Invalid theme." });
    }

    if (theme) websiteSettings.theme = theme;

    if (typeof maintenance === "boolean") {
        websiteSettings.maintenance = maintenance;
    }

    if (announcement && typeof announcement === "object") {
        websiteSettings.announcement = {
            active: Boolean(announcement.active),
            title: String(announcement.title || "").slice(0, 100),
            message: String(announcement.message || "").slice(0, 1000)
        };
    }

    logActivity("WEBSITE SETTINGS", req.session.user, "Settings updated");

    io.emit("settings:update", websiteSettings);

    res.json({ success: true, settings: websiteSettings });
});

// ==========================================
// SOCKET.IO - LIVE CAD AND PUSH TO TALK
// ==========================================

const connectedUsers = new Map();

io.use((socket, next) => {
    const user = socket.request.session?.user;

    if (!user) {
        return next(new Error("Authentication required."));
    }

    if (!getDepartment(user)) {
        return next(new Error("Department access required."));
    }

    next();
});

io.on("connection", socket => {
    const user = socket.request.session.user;
    const department = getDepartment(user);

    connectedUsers.set(socket.id, {
        userId: user.id,
        department
    });

    socket.join(`department:${department}`);

    socket.emit("initial:data", {
        units,
        calls,
        radioMessages: radioMessages.slice(0, 100)
    });

    socket.to(`department:${department}`).emit("voice:peer-joined", {
        id: socket.id,
        username: user.globalName
    });

    socket.on("voice:offer", data => {
        const target = connectedUsers.get(data?.target);

        if (!target || target.department !== department) return;

        io.to(data.target).emit("voice:offer", {
            from: socket.id,
            offer: data.offer
        });
    });

    socket.on("voice:answer", data => {
        const target = connectedUsers.get(data?.target);

        if (!target || target.department !== department) return;

        io.to(data.target).emit("voice:answer", {
            from: socket.id,
            answer: data.answer
        });
    });

    socket.on("voice:ice", data => {
        const target = connectedUsers.get(data?.target);

        if (!target || target.department !== department) return;

        io.to(data.target).emit("voice:ice", {
            from: socket.id,
            candidate: data.candidate
        });
    });

    socket.on("disconnect", () => {
        connectedUsers.delete(socket.id);

        socket.to(`department:${department}`).emit(
            "voice:peer-left",
            socket.id
        );
    });
});

// ==========================================
// MAIN WEBSITE
// ==========================================

app.get("/", (req, res) => {
    const user = req.session.user;

    const userJSON = JSON.stringify(user || null)
        .replace(/</g, "\\u003c");

    res.send(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHTML(E.SERVER_NAME || "Texas State Roleplay")}</title>
<meta name="theme-color" content="#10151d">

<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&display=swap" rel="stylesheet">

<style>
:root {
    --bg: #090e16;
    --panel: rgba(255,255,255,.065);
    --panel-hover: rgba(255,255,255,.105);
    --border: rgba(255,255,255,.11);
    --text: #f7f8fb;
    --muted: #9da9b9;
    --red: #d94343;
    --green: #2eae78;
    --accent: #d94d50;
    --radius: 23px;
}

* { box-sizing:border-box; }

body {
    margin:0;
    min-height:100vh;
    background:var(--bg);
    color:var(--text);
    font-family:Inter,Arial,sans-serif;
    overflow-x:hidden;
}

body.light {
    --bg:#edf0f5;
    --panel:rgba(255,255,255,.75);
    --panel-hover:rgba(255,255,255,.95);
    --border:rgba(0,0,0,.08);
    --text:#161d29;
    --muted:#697586;
}

#background {
    position:fixed;
    inset:0;
    z-index:-2;
    pointer-events:none;
    background:
        radial-gradient(ellipse at 10% 15%,rgba(177,38,53,.17),transparent 38%),
        radial-gradient(ellipse at 90% 80%,rgba(28,135,91,.16),transparent 40%),
        linear-gradient(140deg,#090e16,#111b25);
    transition:background .3s;
}

#mouseLight {
    position:fixed;
    inset:0;
    z-index:-1;
    pointer-events:none;
    background:radial-gradient(
        500px circle at var(--mx,50%) var(--my,50%),
        rgba(255,255,255,.075),
        transparent 70%
    );
}

.snow {
    position:fixed;
    top:-20px;
    color:white;
    opacity:.45;
    pointer-events:none;
    z-index:20;
    animation:fall linear infinite;
}

@keyframes fall {
    to { transform:translateY(110vh) rotate(360deg); }
}

nav {
    position:sticky;
    top:12px;
    z-index:30;
    margin:12px auto;
    width:min(1250px,calc(100% - 28px));
    display:flex;
    align-items:center;
    justify-content:space-between;
    padding:13px 18px;
    border:1px solid var(--border);
    border-radius:22px;
    background:rgba(20,27,38,.68);
    backdrop-filter:blur(25px);
    -webkit-backdrop-filter:blur(25px);
    box-shadow:0 12px 45px rgba(0,0,0,.18);
}

.brand {
    display:flex;
    align-items:center;
    gap:11px;
    font-weight:800;
    letter-spacing:-.5px;
}

.brand img {
    width:39px;
    height:39px;
    border-radius:13px;
    object-fit:cover;
}

.brand-icon {
    width:39px;
    height:39px;
    display:grid;
    place-items:center;
    background:linear-gradient(140deg,#c83242,#237c58);
    border-radius:13px;
}

.navlinks {
    display:flex;
    flex-wrap:wrap;
    gap:5px;
    align-items:center;
}

.navlinks button {
    border:0;
    background:transparent;
    color:#c2cbd8;
    padding:10px 12px;
    border-radius:12px;
    cursor:pointer;
    font-weight:600;
}

.navlinks button:hover,
.navlinks button.active {
    background:rgba(255,255,255,.1);
    color:white;
}

button {
    font:inherit;
}

.action {
    border:1px solid var(--border);
    background:var(--panel);
    color:var(--text);
    padding:11px 17px;
    border-radius:13px;
    cursor:pointer;
    font-weight:700;
    transition:.2s;
}

.action:hover {
    background:var(--panel-hover);
    transform:translateY(-2px);
}

.action.primary {
    background:linear-gradient(120deg,#a92f42,#d94c50);
    border:0;
    color:white;
}

.action.green {
    background:linear-gradient(120deg,#207a54,#31a878);
    color:white;
    border:0;
}

.container {
    width:min(1150px,calc(100% - 32px));
    margin:35px auto 80px;
}

.page { display:none; animation:appear .35s ease; }
.page.active { display:block; }

@keyframes appear {
    from { opacity:0; transform:translateY(12px); }
    to { opacity:1; transform:translateY(0); }
}

.hero {
    position:relative;
    min-height:410px;
    padding:60px 48px;
    border:1px solid var(--border);
    border-radius:32px;
    overflow:hidden;
    display:flex;
    align-items:center;
    background:
        linear-gradient(90deg,rgba(8,13,22,.95),rgba(8,13,22,.45)),
        radial-gradient(circle at 85% 40%,rgba(195,49,65,.4),transparent 40%),
        radial-gradient(circle at 80% 80%,rgba(30,143,96,.28),transparent 35%);
    box-shadow:0 25px 80px rgba(0,0,0,.2);
}

.hero:after {
    content:"❄";
    position:absolute;
    right:9%;
    top:10%;
    font-size:180px;
    opacity:.08;
    animation:spin 30s linear infinite;
}

@keyframes spin { to { transform:rotate(360deg); } }

.hero-content { max-width:650px; position:relative; z-index:1; }

.eyebrow {
    color:#e4a5a7;
    font-size:12px;
    font-weight:800;
    letter-spacing:2px;
    text-transform:uppercase;
}

h1 {
    font-size:clamp(38px,6vw,67px);
    letter-spacing:-3px;
    line-height:1.04;
    margin:18px 0;
}

h2 {
    font-size:29px;
    letter-spacing:-1px;
}

h3 { letter-spacing:-.5px; }

p { color:var(--muted); line-height:1.7; }

.hero-buttons {
    display:flex;
    gap:12px;
    flex-wrap:wrap;
    margin-top:27px;
}

.section-title {
    margin:42px 0 18px;
    display:flex;
    justify-content:space-between;
    align-items:center;
    gap:12px;
}

.grid {
    display:grid;
    grid-template-columns:repeat(3,minmax(0,1fr));
    gap:17px;
}

.grid.two { grid-template-columns:repeat(2,minmax(0,1fr)); }

.glass {
    position:relative;
    overflow:hidden;
    border:1px solid var(--border);
    background:var(--panel);
    backdrop-filter:blur(22px);
    -webkit-backdrop-filter:blur(22px);
    border-radius:var(--radius);
    padding:23px;
    box-shadow:0 12px 40px rgba(0,0,0,.08);
    transition:transform .25s,border-color .25s,background .25s;
}

.glass:hover {
    transform:translateY(-4px);
    border-color:rgba(255,255,255,.27);
    background:var(--panel-hover);
}

.department-icon {
    width:54px;
    height:54px;
    display:grid;
    place-items:center;
    font-size:25px;
    background:rgba(255,255,255,.09);
    border-radius:17px;
    margin-bottom:15px;
}

.stat {
    font-size:32px;
    font-weight:800;
    letter-spacing:-1px;
}

.muted { color:var(--muted); }

.small { font-size:12px; }

.badge {
    display:inline-flex;
    align-items:center;
    padding:7px 11px;
    border-radius:30px;
    background:rgba(255,255,255,.09);
    font-size:11px;
    font-weight:800;
    color:#e8eaf0;
}

.green-text { color:#54d49c; }
.red-text { color:#ff8585; }

.field {
    width:100%;
    padding:13px 15px;
    background:rgba(0,0,0,.2);
    border:1px solid var(--border);
    border-radius:13px;
    color:white;
    outline:none;
    margin:7px 0 15px;
}

select.field option { background:#151b26; }

.field:focus { border-color:#c94c58; }

label {
    color:var(--muted);
    font-size:13px;
    font-weight:600;
}

.list {
    display:flex;
    flex-direction:column;
    gap:10px;
}

.list-item {
    padding:14px;
    border:1px solid var(--border);
    border-radius:14px;
    background:rgba(255,255,255,.035);
    display:flex;
    justify-content:space-between;
    align-items:center;
    gap:12px;
}

.profile {
    display:flex;
    align-items:center;
    gap:12px;
}

.profile img {
    width:45px;
    height:45px;
    border-radius:50%;
}

.avatar {
    width:65px;
    height:65px;
    border-radius:20px;
    object-fit:cover;
}

hr {
    border:0;
    border-top:1px solid var(--border);
    margin:20px 0;
}

.hidden { display:none !important; }

footer {
    border-top:1px solid var(--border);
    text-align:center;
    padding:30px 15px;
    color:var(--muted);
}

.radio-box {
    height:220px;
    overflow:auto;
    padding:13px;
    background:rgba(0,0,0,.22);
    border:1px solid var(--border);
    border-radius:14px;
    margin:15px 0;
}

.radio-message {
    padding:9px 0;
    border-bottom:1px solid var(--border);
    font-size:13px;
}

.call-card {
    border-left:3px solid #d94c50;
}

#toast {
    position:fixed;
    bottom:25px;
    right:25px;
    z-index:100;
    background:rgba(25,33,45,.95);
    color:white;
    padding:15px 20px;
    border-radius:14px;
    border:1px solid var(--border);
    opacity:0;
    transform:translateY(20px);
    transition:.25s;
    pointer-events:none;
}

#toast.show { opacity:1; transform:translateY(0); }

#loginScreen {
    min-height:75vh;
    display:grid;
    place-items:center;
}

.login-card {
    width:min(450px,100%);
    text-align:center;
    padding:45px 30px;
}

.ptt {
    width:100%;
    padding:22px;
    border-radius:17px;
    background:linear-gradient(120deg,#a92f42,#d94c50);
    color:white;
    border:0;
    font-size:16px;
    font-weight:800;
    cursor:pointer;
    user-select:none;
    touch-action:none;
}

.ptt.speaking {
    background:linear-gradient(120deg,#1d8659,#37bb83);
    box-shadow:0 0 35px rgba(55,187,131,.3);
}

.table-wrap { overflow:auto; }

table {
    width:100%;
    border-collapse:collapse;
    font-size:13px;
}

th,td {
    padding:13px;
    text-align:left;
    border-bottom:1px solid var(--border);
}

th { color:var(--muted); }

@media(max-width:850px) {
    nav { align-items:flex-start; flex-direction:column; gap:12px; }
    .navlinks { width:100%; overflow-x:auto; flex-wrap:nowrap; }
    .navlinks button { white-space:nowrap; }
    .grid { grid-template-columns:repeat(2,minmax(0,1fr)); }
    .hero { padding:38px 25px; }
}

@media(max-width:550px) {
    .grid,.grid.two { grid-template-columns:1fr; }
    h1 { letter-spacing:-2px; }
    .hero { min-height:350px; }
}
</style>
</head>

<body>
<div id="background"></div>
<div id="mouseLight"></div>

<nav>
    <div class="brand">
        ${E.LOGO_URL ? `<img src="${escapeHTML(E.LOGO_URL)}" alt="Logo">` : `<div class="brand-icon">⭐</div>`}
        <span>${escapeHTML(E.SERVER_NAME || "Texas State Roleplay")} <span style="color:#d94c50">❄</span></span>
    </div>

    <div class="navlinks" id="navlinks">
        <button class="active" data-page="home">Home</button>
        <button data-page="information">Information</button>
        <button data-page="departments">Departments</button>
        <button data-page="cad">CAD</button>
        <button data-page="staff">Staff</button>
        <button data-page="news">News</button>
        <button data-page="applications">Applications</button>
        <button data-page="credits">Credits</button>
    </div>

    <div id="navUser"></div>
</nav>

<main class="container">

<div id="loginScreen" class="hidden">
    <div class="glass login-card">
        <div style="font-size:45px">❄️</div>
        <h2>Welcome to Texas</h2>
        <p>Login using your Discord account to access your department and CAD.</p>
        <a href="/auth/discord">
            <button class="action primary" style="width:100%;padding:16px">
                Continue with Discord
            </button>
        </a>
        <p class="small">You must be a member of our Discord server.</p>
    </div>
</div>

<section class="page active" id="page-home">

    <div class="hero">
        <div class="hero-content">
            <div class="eyebrow">❄ TEXAS STATE ROLEPLAY</div>
            <h1>Welcome to<br>Texas State.</h1>
            <p>
                Experience professional emergency services roleplay.
                Join our departments, respond to incidents and become part
                of our community.
            </p>
            <div class="hero-buttons">
                <button class="action primary" onclick="showPage('departments')">
                    Explore Departments →
                </button>
                <button class="action" onclick="showPage('information')">
                    Learn More
                </button>
            </div>
        </div>
    </div>

    <div class="section-title">
        <h2>Server Overview</h2>
        <span class="badge">ER:LC</span>
    </div>

    <div class="grid">
        <div class="glass">
            <div class="department-icon">🚔</div>
            <div class="stat" id="playerCount">--</div>
            <p>Players Online</p>
        </div>
        <div class="glass">
            <div class="department-icon">🚒</div>
            <div class="stat">3</div>
            <p>Departments</p>
        </div>
        <div class="glass">
            <div class="department-icon">🟢</div>
            <div class="stat" id="serverStatus">Checking</div>
            <p>Server Status</p>
        </div>
    </div>

    <div class="section-title">
        <h2>Our Departments</h2>
        <button class="action" onclick="showPage('departments')">View All</button>
    </div>

    <div class="grid">
        <div class="glass">
            <div class="department-icon">🚓</div>
            <h3>Law Enforcement</h3>
            <p>Protect the community and enforce the law.</p>
        </div>
        <div class="glass">
            <div class="department-icon">🚒</div>
            <h3>Fire & Rescue</h3>
            <p>Respond to emergencies and save lives.</p>
        </div>
        <div class="glass">
            <div class="department-icon">🎧</div>
            <h3>Texas Communications</h3>
            <p>Coordinate emergency services and dispatch.</p>
        </div>
    </div>
</section>

<section class="page" id="page-information">
    <h1>Information</h1>
    <p>Everything you need to know about Texas State Roleplay.</p>

    <div class="grid two">
        <div class="glass">
            <h3>About Us</h3>
            <p>
                Texas State Roleplay is an ER:LC roleplay community focused
                on organised emergency services, communication and enjoyable
                roleplay experiences.
            </p>
        </div>
        <div class="glass">
            <h3>Community Standards</h3>
            <p>
                Respect other members, follow staff instructions,
                maintain realistic roleplay and follow department policies.
            </p>
        </div>
        <div class="glass">
            <h3>Requirements</h3>
            <p>
                A Discord account, membership in our Discord server
                and the required department permissions.
            </p>
        </div>
        <div class="glass">
            <h3>Getting Started</h3>
            <p>
                Join the Discord, review the rules, apply for a department
                and use the website CAD after receiving your department role.
            </p>
        </div>
    </div>
</section>

<section class="page" id="page-departments">
    <h1>Departments</h1>
    <p>Explore the three divisions of Texas State Roleplay.</p>

    <div class="grid">
        <div class="glass">
            <div class="department-icon">🚔</div>
            <span class="badge">LEO</span>
            <h2>Law Enforcement</h2>
            <p>Police services, patrol operations, traffic enforcement and public safety.</p>
        </div>
        <div class="glass">
            <div class="department-icon">🚒</div>
            <span class="badge">FIRE & RESCUE</span>
            <h2>Fire & Rescue</h2>
            <p>Fire response, rescue operations and emergency medical assistance.</p>
        </div>
        <div class="glass">
            <div class="department-icon">🎧</div>
            <span class="badge">DISPATCH</span>
            <h2>Texas Communications</h2>
            <p>Radio communications, emergency call management and unit coordination.</p>
        </div>
    </div>
</section>

<section class="page" id="page-cad">
    <div id="cadLocked" class="glass">
        <h1>Texas CAD</h1>
        <p>Login using Discord and obtain a department role to access the CAD.</p>
        <button class="action primary" onclick="location.href='/auth/discord'">
            Login with Discord
        </button>
    </div>

    <div id="cadContent" class="hidden">
        <div class="section-title">
            <div>
                <div class="eyebrow">TEXAS STATE OPERATIONS</div>
                <h1 style="margin:10px 0">CAD System</h1>
                <p id="cadDepartment">Department</p>
            </div>
            <span class="badge green-text">● CONNECTED</span>
        </div>

        <div class="grid two">
            <div class="glass">
                <h3>Unit Sign-In</h3>
                <label>Unit Callsign</label>
                <input class="field" id="callsign" placeholder="Example: 1-Adam-01">
                <button class="action primary" onclick="signIn()">Sign In</button>
                <button class="action" onclick="signOut()">Sign Out</button>
                <hr>
                <label>Unit Status</label>
                <select class="field" id="unitStatus">
                    <option>Available</option>
                    <option>En Route</option>
                    <option>On Scene</option>
                    <option>Busy</option>
                    <option>Out of Service</option>
                </select>
                <button class="action" onclick="changeStatus()">Update Status</button>
            </div>

            <div class="glass">
                <h3>My Account</h3>
                <div id="cadProfile"></div>
                <hr>
                <h3>Push To Talk</h3>
                <p class="small">Allow microphone access before transmitting.</p>
                <button class="ptt" id="pttButton">
                    🎙 HOLD TO TRANSMIT
                </button>
                <p class="small" id="voiceStatus">Radio disconnected</p>
                <audio id="remoteAudio" autoplay></audio>
            </div>
        </div>

        <div class="section-title">
            <h2>Active Units</h2>
            <span class="badge" id="unitTotal">0 UNITS</span>
        </div>
        <div class="glass list" id="unitList"></div>

        <div class="section-title">
            <h2>Dispatch Calls</h2>
        </div>

        <div class="glass" id="dispatchCreator">
            <h3>Create Dispatch Call</h3>
            <label>Call Title</label>
            <input class="field" id="callTitle" placeholder="Example: Traffic Collision">
            <label>Location</label>
            <input class="field" id="callLocation" placeholder="Location">
            <label>Description</label>
            <textarea class="field" id="callDescription" rows="3" placeholder="Incident details"></textarea>
            <button class="action primary" onclick="createCall()">Create Call</button>
        </div>

        <div class="glass list" id="callList"></div>

        <div class="section-title">
            <h2>Radio Communications</h2>
        </div>

        <div class="glass">
            <div class="radio-box" id="radioMessages"></div>
            <input class="field" id="radioInput" placeholder="Enter radio message...">
            <button class="action green" onclick="sendRadio()">Transmit Message</button>
        </div>
    </div>
</section>

<section class="page" id="page-staff">
    <div id="staffLocked" class="glass">
        <h1>Staff Dashboard</h1>
        <p>This area is restricted to authorised Texas State Roleplay staff.</p>
    </div>

    <div id="staffContent" class="hidden">
        <div class="eyebrow">ADMINISTRATION</div>
        <h1>Staff Dashboard</h1>
        <p>Manage your website and monitor server activity.</p>

        <div class="grid">
            <div class="glass">
                <div class="stat" id="staffUnits">0</div>
                <p>Website CAD Units</p>
            </div>
            <div class="glass">
                <div class="stat" id="staffCalls">0</div>
                <p>Active Calls</p>
            </div>
            <div class="glass">
                <div class="stat" id="staffLogs">0</div>
                <p>Website Activity Logs</p>
            </div>
        </div>

        <div class="section-title"><h2>Website Management</h2></div>
        <div class="glass">
            <label>Website Theme</label>
            <select class="field" id="themeSelect">
                <option value="christmas">Christmas</option>
                <option value="dark">Dark</option>
                <option value="light">Light</option>
            </select>

            <label>Maintenance Mode</label>
            <select class="field" id="maintenanceSelect">
                <option value="false">Disabled</option>
                <option value="true">Enabled</option>
            </select>

            <hr>
            <h3>Announcement</h3>
            <label>Title</label>
            <input class="field" id="announcementTitle">
            <label>Message</label>
            <textarea class="field" id="announcementMessage" rows="3"></textarea>
            <label>
                <input type="checkbox" id="announcementActive">
                Show announcement
            </label>
            <hr>
            <button class="action primary" onclick="saveSettings()">Save Website Settings</button>
        </div>

        <div class="section-title"><h2>ER:LC Monitoring</h2></div>
        <div class="glass">
            <select class="field" id="erlcLogType">
                <option value="players">Players</option>
                <option value="queue">Queue</option>
                <option value="killlogs">Kill Logs</option>
                <option value="commandlogs">Command Logs</option>
                <option value="joinlogs">Join Logs</option>
                <option value="modcalls">Mod Calls</option>
            </select>
            <button class="action primary" onclick="loadERLCLogs()">Load ER:LC Data</button>
            <pre id="erlcOutput" style="white-space:pre-wrap;overflow:auto;max-height:400px"></pre>
        </div>

        <div class="section-title"><h2>Website Activity</h2></div>
        <div class="glass table-wrap">
            <table>
                <thead><tr><th>Type</th><th>User</th><th>Details</th><th>Date</th></tr></thead>
                <tbody id="activityTable"></tbody>
            </table>
        </div>
    </div>
</section>

<section class="page" id="page-news">
    <h1>News & Announcements</h1>
    <div class="glass" id="announcementDisplay">
        <h2>Welcome to Texas State Roleplay</h2>
        <p>Keep an eye on this page for community announcements.</p>
    </div>
</section>

<section class="page" id="page-applications">
    <h1>Applications</h1>
    <p>Join one of our emergency services departments.</p>
    <div class="grid">
        <div class="glass">
            <div class="department-icon">🚔</div>
            <h3>Law Enforcement</h3>
            <p>Interested in joining our law enforcement division?</p>
            <a href="${escapeHTML(E.DISCORD_INVITE || "https://discord.com")}" target="_blank" rel="noopener">
                <button class="action primary">Apply Through Discord</button>
            </a>
        </div>
        <div class="glass">
            <div class="department-icon">🚒</div>
            <h3>Fire & Rescue</h3>
            <p>Help protect and assist the community.</p>
            <a href="${escapeHTML(E.DISCORD_INVITE || "https://discord.com")}" target="_blank" rel="noopener">
                <button class="action primary">Apply Through Discord</button>
            </a>
        </div>
        <div class="glass">
            <div class="department-icon">🎧</div>
            <h3>Texas Communications</h3>
            <p>Become part of our dispatch team.</p>
            <a href="${escapeHTML(E.DISCORD_INVITE || "https://discord.com")}" target="_blank" rel="noopener">
                <button class="action primary">Apply Through Discord</button>
            </a>
        </div>
    </div>
</section>

<section class="page" id="page-credits">
    <h1>Credits</h1>
    <p>The people behind Texas State Roleplay.</p>
    <div class="grid two">
        <div class="glass">
            <div class="department-icon">👑</div>
            <span class="badge">SERVER OWNER</span>
            <h2>Rednight</h2>
            <p>Server Owner</p>
        </div>
        <div class="glass">
            <div class="department-icon">💻</div>
            <span class="badge">DEVELOPMENT</span>
            <h2>Ducky.orgg</h2>
            <p>Website Developer & Ownership</p>
        </div>
    </div>
</section>

</main>

<footer>
    <strong>Texas State Roleplay</strong>
    <p>Owned by Rednight · Website developed by Ducky.orgg</p>
    <span class="small">❄ Made for the Texas State Roleplay community ❄</span>
</footer>

<div id="toast"></div>

<script src="/socket.io/socket.io.js"></script>

<script>
const CURRENT_USER = ${userJSON};

let ME = CURRENT_USER;
let SETTINGS = {};
let socket = null;
let myStream = null;
let peers = {};
let peerNames = {};
let cadData = { units: [], calls: [], radioMessages: [] };

const $ = id => document.getElementById(id);

function toast(message) {
    const el = $("toast");
    el.textContent = message;
    el.classList.add("show");
    setTimeout(() => el.classList.remove("show"), 2800);
}

async function api(url, options = {}) {
    const response = await fetch(url, {
        ...options,
        headers: {
            "Content-Type": "application/json",
            ...(options.headers || {})
        }
    });

    const data = await response.json().catch(() => ({}));

    if (!response.ok) {
        throw new Error(data.error || "Something went wrong.");
    }

    return data;
}

function showPage(name) {
    document.querySelectorAll(".page").forEach(page => {
        page.classList.remove("active");
    });

    $("page-" + name)?.classList.add("active");

    document.querySelectorAll("[data-page]").forEach(button => {
        button.classList.toggle("active", button.dataset.page === name);
    });

    if (name === "cad") loadCAD();
    if (name === "staff") loadStaff();
}

document.querySelectorAll("[data-page]").forEach(button => {
    button.addEventListener("click", () => showPage(button.dataset.page));
});

function setupUser() {
    if (!ME) {
        $("loginScreen").classList.remove("hidden");
        $("navUser").innerHTML =
            '<a href="/auth/discord"><button class="action primary">Login with Discord</button></a>';
        $("cadLocked").classList.remove("hidden");
        return;
    }

    $("loginScreen").classList.add("hidden");

    $("navUser").innerHTML =
        '<div class="profile">' +
        '<img src="' + escapeText(ME.avatar) + '">' +
        '<span class="small">' + escapeText(ME.globalName) + '</span>' +
        '<a href="/auth/logout"><button class="action">Logout</button></a>' +
        '</div>';

    if (ME.department) {
        $("cadLocked").classList.add("hidden");
        $("cadContent").classList.remove("hidden");
    }

    if (ME.isStaff) {
        $("staffLocked").classList.add("hidden");
        $("staffContent").classList.remove("hidden");
    }
}

function escapeText(value) {
    return String(value ?? "").replace(/[&<>"']/g, c => ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#039;"
    })[c]);
}

// Christmas snow.
for (let i = 0; i < 28; i++) {
    const snow = document.createElement("div");
    snow.className = "snow";
    snow.textContent = "❄";
    snow.style.left = Math.random() * 100 + "vw";
    snow.style.fontSize = (8 + Math.random() * 12) + "px";
    snow.style.animationDuration = (9 + Math.random() * 18) + "s";
    snow.style.animationDelay = (-Math.random() * 20) + "s";
    document.body.appendChild(snow);
}

// Mouse-following lighting.
document.addEventListener("mousemove", e => {
    document.documentElement.style.setProperty("--mx", e.clientX + "px");
    document.documentElement.style.setProperty("--my", e.clientY + "px");
});

async function loadServer() {
    try {
        const data = await api("/api/server");
        $("serverStatus").textContent = "Online";
        $("playerCount").textContent =
            (data.CurrentPlayers ?? data.currentPlayers ?? "--") +
            "/" +
            (data.MaxPlayers ?? data.maxPlayers ?? "?");
    } catch {
        $("serverStatus").textContent = "Unavailable";
    }
}

// ==========================================
// CAD
// ==========================================

async function loadCAD() {
    if (!ME || !ME.department) return;

    $("cadDepartment").textContent =
        ME.department.toUpperCase() + " DEPARTMENT";

    $("cadProfile").innerHTML =
        '<div class="profile"><img class="avatar" src="' +
        escapeText(ME.avatar) + '"><div><strong>' +
        escapeText(ME.globalName) +
        '</strong><p class="small">' +
        escapeText(ME.department.toUpperCase()) +
        '</p></div></div>';

    const isDispatch = ME.department === "communications";

    $("dispatchCreator").classList.toggle(
        "hidden",
        !isDispatch && !ME.isStaff
    );

    try {
        const [unitData, callData, radioData] = await Promise.all([
            api("/api/cad/units"),
            api("/api/cad/calls"),
            api("/api/cad/radio")
        ]);

        cadData.units = unitData;
        cadData.calls = callData;
        cadData.radioMessages = radioData;

        renderCAD();
        connectSocket();
    } catch (error) {
        toast(error.message);
    }
}

function renderCAD() {
    $("unitTotal").textContent = cadData.units.length + " UNITS";

    $("unitList").innerHTML = cadData.units.length
        ? cadData.units.map(unit =>
            '<div class="list-item"><div><strong>' +
            escapeText(unit.callsign) +
            '</strong><p class="small">' +
            escapeText(unit.username) +
            '</p></div><span class="badge">' +
            escapeText(unit.status) +
            '</span></div>'
        ).join("")
        : "<p>No active units.</p>";

    $("callList").innerHTML = cadData.calls.length
        ? cadData.calls.map(call =>
            '<div class="glass call-card"><div style="display:flex;justify-content:space-between;gap:10px"><strong>' +
            escapeText(call.title) +
            '</strong><span class="badge">' +
            escapeText(call.status) +
            '</span></div><p>' +
            escapeText(call.location) +
            '</p><p class="small">' +
            escapeText(call.description) +
            '</p><p class="small">Created by ' +
            escapeText(call.createdBy) +
            '</p>' +
            (ME.department === "communications" || ME.isStaff
                ? '<button class="action" onclick="closeCall(\\'' +
                  escapeText(call.id) + '\\')">Close Call</button>'
                : '') +
            '</div>'
        ).join("")
        : "<p>No dispatch calls currently active.</p>";

    $("radioMessages").innerHTML = cadData.radioMessages.map(message =>
        '<div class="radio-message"><strong>' +
        escapeText(message.callsign) +
        '</strong> <span class="muted">(' +
        escapeText(message.department) +
        ')</span><p>' +
        escapeText(message.message) +
        '</p></div>'
    ).join("");
}

async function signIn() {
    try {
        await api("/api/cad/signin", {
            method: "POST",
            body: JSON.stringify({
                callsign: $("callsign").value
            })
        });

        toast("Unit signed in.");
        await loadCAD();
    } catch (error) {
        toast(error.message);
    }
}

async function signOut() {
    try {
        await api("/api/cad/signout", { method: "POST" });
        toast("Unit signed out.");
        await loadCAD();
    } catch (error) {
        toast(error.message);
    }
}

async function changeStatus() {
    try {
        await api("/api/cad/status", {
            method: "POST",
            body: JSON.stringify({
                status: $("unitStatus").value
            })
        });

        toast("Unit status updated.");
    } catch (error) {
        toast(error.message);
    }
}

async function createCall() {
    try {
        await api("/api/cad/calls", {
            method: "POST",
            body: JSON.stringify({
                title: $("callTitle").value,
                location: $("callLocation").value,
                description: $("callDescription").value
            })
        });

        $("callTitle").value = "";
        $("callLocation").value = "";
        $("callDescription").value = "";

        toast("Dispatch call created.");
    } catch (error) {
        toast(error.message);
    }
}

async function closeCall(id) {
    try {
        await api("/api/cad/calls/" + encodeURIComponent(id) + "/close", {
            method: "POST"
        });

        toast("Call closed.");
    } catch (error) {
        toast(error.message);
    }
}

async function sendRadio() {
    try {
        await api("/api/cad/radio", {
            method: "POST",
            body: JSON.stringify({
                message: $("radioInput").value
            })
        });

        $("radioInput").value = "";
    } catch (error) {
        toast(error.message);
    }
}

// ==========================================
// LIVE SOCKET CONNECTION
// ==========================================

function connectSocket() {
    if (socket || !ME?.department) return;

    socket = io();

    socket.on("connect", () => {
        $("voiceStatus").textContent = "Radio connected";
    });

    socket.on("connect_error", error => {
        $("voiceStatus").textContent = "Connection error";
        console.error(error.message);
    });

    socket.on("initial:data", data => {
        cadData = data;
        renderCAD();
    });

    socket.on("units:update", data => {
        cadData.units = data.filter(
            unit => unit.department === ME.department
        );
        renderCAD();
    });

    socket.on("calls:update", data => {
        cadData.calls = data;
        renderCAD();
    });

    socket.on("radio:new", data => {
        cadData.radioMessages.unshift(data);
        cadData.radioMessages = cadData.radioMessages.slice(0, 100);
        renderCAD();
    });

    socket.on("voice:peer-joined", async peer => {
        peerNames[peer.id] = peer.username;
        if (myStream) await createOffer(peer.id);
    });

    socket.on("voice:offer", async data => {
        try {
            const pc = getPeer(data.from);

            await pc.setRemoteDescription(data.offer);

            const answer = await pc.createAnswer();
            await pc.setLocalDescription(answer);

            socket.emit("voice:answer", {
                target: data.from,
                answer
            });
        } catch (error) {
            console.error("Voice offer:", error);
        }
    });

    socket.on("voice:answer", async data => {
        const pc = peers[data.from];
        if (pc) {
            await pc.setRemoteDescription(data.answer);
        }
    });

    socket.on("voice:ice", async data => {
        const pc = peers[data.from];

        if (pc && data.candidate) {
            try {
                await pc.addIceCandidate(data.candidate);
            } catch (error) {
                console.error(error);
            }
        }
    });

    socket.on("voice:peer-left", id => {
        if (peers[id]) peers[id].close();
        delete peers[id];
        delete peerNames[id];
    });
}

// ==========================================
// WEBRTC PUSH TO TALK
// ==========================================

function getPeer(id) {
    if (peers[id]) return peers[id];

    const pc = new RTCPeerConnection({
        iceServers: [
            { urls: "stun:stun.l.google.com:19302" }
        ]
    });

    peers[id] = pc;

    if (myStream) {
        myStream.getTracks().forEach(track => {
            pc.addTrack(track, myStream);
        });
    }

    pc.onicecandidate = event => {
        if (event.candidate) {
            socket.emit("voice:ice", {
                target: id,
                candidate: event.candidate
            });
        }
    };

    pc.ontrack = event => {
        const audio = $("remoteAudio");

        audio.srcObject = event.streams[0];
        audio.play().catch(() => {});
    };

    return pc;
}

async function createOffer(id) {
    try {
        const pc = getPeer(id);

        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);

        socket.emit("voice:offer", {
            target: id,
            offer
        });
    } catch (error) {
        console.error("Voice offer creation:", error);
    }
}

const pttButton = $("pttButton");

async function startPTT(event) {
    event?.preventDefault();

    if (!ME?.department || !socket?.connected) {
        toast("Connect to your department radio first.");
        return;
    }

    try {
        if (!myStream) {
            myStream = await navigator.mediaDevices.getUserMedia({
                audio: {
                    echoCancellation: true,
                    noiseSuppression: true
                }
            });

            myStream.getAudioTracks().forEach(track => {
                track.enabled = false;
            });

            for (const id of Object.keys(peerNames)) {
                await createOffer(id);
            }
        }

        myStream.getAudioTracks().forEach(track => {
            track.enabled = true;
        });

        pttButton.classList.add("speaking");
        pttButton.textContent = "● TRANSMITTING - RELEASE TO STOP";

    } catch (error) {
        toast("Microphone access unavailable. Use HTTPS or localhost.");
        console.error(error);
    }
}

function stopPTT() {
    if (myStream) {
        myStream.getAudioTracks().forEach(track => {
            track.enabled = false;
        });
    }

    pttButton.classList.remove("speaking");
    pttButton.textContent = "🎙 HOLD TO TRANSMIT";
}

pttButton.addEventListener("pointerdown", startPTT);
pttButton.addEventListener("pointerup", stopPTT);
pttButton.addEventListener("pointercancel", stopPTT);
pttButton.addEventListener("pointerleave", stopPTT);
window.addEventListener("blur", stopPTT);

// ==========================================
// STAFF DASHBOARD
// ==========================================

async function loadStaff() {
    if (!ME?.isStaff) return;

    try {
        const [settings, activity, unitData, callData] = await Promise.all([
            api("/api/staff/settings"),
            api("/api/staff/activity"),
            api("/api/cad/units").catch(() => []),
            api("/api/cad/calls").catch(() => [])
        ]);

        SETTINGS = settings;

        $("themeSelect").value = settings.theme;
        $("maintenanceSelect").value = String(settings.maintenance);

        $("announcementTitle").value = settings.announcement.title;
        $("announcementMessage").value = settings.announcement.message;
        $("announcementActive").checked = settings.announcement.active;

        $("staffUnits").textContent = unitsForStaff();
        $("staffCalls").textContent = callsForStaff();
        $("staffLogs").textContent = activity.length;

        $("activityTable").innerHTML = activity.map(log =>
            '<tr><td>' + escapeText(log.type) +
            '</td><td>' + escapeText(log.user) +
            '</td><td>' + escapeText(log.details) +
            '</td><td>' + escapeText(new Date(log.timestamp).toLocaleString()) +
            '</td></tr>'
        ).join("");

    } catch (error) {
        toast(error.message);
    }
}

function unitsForStaff() {
    return "—";
}

function callsForStaff() {
    return "—";
}

async function saveSettings() {
    try {
        const result = await api("/api/staff/settings", {
            method: "POST",
            body: JSON.stringify({
                theme: $("themeSelect").value,
                maintenance: $("maintenanceSelect").value === "true",
                announcement: {
                    active: $("announcementActive").checked,
                    title: $("announcementTitle").value,
                    message: $("announcementMessage").value
                }
            })
        });

        SETTINGS = result.settings;
        applyTheme(SETTINGS.theme);
        toast("Website settings saved.");
    } catch (error) {
        toast(error.message);
    }
}

async function loadERLCLogs() {
    try {
        const type = $("erlcLogType").value;

        const data = await api(
            "/api/staff/erlc/" + encodeURIComponent(type)
        );

        $("erlcOutput").textContent = JSON.stringify(data, null, 2);

    } catch (error) {
        toast(error.message);
    }
}

// ==========================================
// THEMES AND ANNOUNCEMENTS
// ==========================================

function applyTheme(theme) {
    document.body.classList.toggle("light", theme === "light");

    if (theme === "christmas") {
        $("background").style.background =
            "radial-gradient(ellipse at 10% 15%,rgba(177,38,53,.17),transparent 38%),radial-gradient(ellipse at 90% 80%,rgba(28,135,91,.16),transparent 40%),linear-gradient(140deg,#090e16,#111b25)";
    }

    if (theme === "dark") {
        $("background").style.background =
            "linear-gradient(140deg,#080b12,#17202d)";
    }

    if (theme === "light") {
        $("background").style.background =
            "linear-gradient(140deg,#e9edf5,#f7f8fb)";
    }
}

function renderAnnouncement(settings) {
    if (!settings?.announcement) return;

    const announcement = settings.announcement;

    $("announcementDisplay").innerHTML = announcement.active
        ? "<h2>" + escapeText(announcement.title) +
          "</h2><p>" + escapeText(announcement.message) + "</p>"
        : "<h2>Welcome to Texas State Roleplay</h2><p>Keep an eye on this page for community announcements.</p>";
}

async function initialise() {
    try {
        const data = await api("/api/me");

        ME = data.user;
        SETTINGS = data.settings;

        setupUser();
        applyTheme(SETTINGS.theme);
        renderAnnouncement(SETTINGS);

    } catch (error) {
        console.error(error);
    }

    loadServer();
    setInterval(loadServer, 30000);
}

initialise();
</script>
</body>
</html>`);
});

// ==========================================
// HEALTH CHECK
// ==========================================

app.get("/health", (req, res) => {
    res.json({
        status: "online",
        server: E.SERVER_NAME || "Texas State Roleplay",
        uptime: process.uptime()
    });
});

// ==========================================
// START SERVER
// ==========================================

server.listen(PORT, () => {
    console.log("-------------------------------------");
    console.log(" TEXAS STATE ROLEPLAY WEBSITE");
    console.log("-------------------------------------");
    console.log("Website: http://localhost:" + PORT);
    console.log("Health: http://localhost:" + PORT + "/health");
    console.log("CAD: Enabled");
    console.log("Discord OAuth2: Enabled");
    console.log("Socket.IO: Enabled");
    console.log("-------------------------------------");
});

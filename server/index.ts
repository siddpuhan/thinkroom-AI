import express from "express";
import cors from "cors";
import { PORT, getAllowedOrigins } from "./config/env.js";
import { createServer } from "http";
import { Server } from "socket.io";

import connectDB, { getDB } from "./config/db.js";
import messageRoutes from "./routes/messageRoutes.js";
import resourceRoutes from "./routes/resourceRoutes.js";
import { syncUser } from "./controllers/userController.js";
import { MemoryService } from "./services/memory/MemoryService.js";
import { setupSocket } from "./controllers/socketController.js";
import { AIWorker } from "./services/ai/AIWorker.js";
import { AuthService } from "./services/auth/auth.service.js";
import { RoomAuthorizationService } from "./services/auth/roomAuthorization.service.js";
import { securityMiddleware } from "./middleware/security.js";
import { httpLogger } from "./middleware/logger.js";
import { errorHandler } from "./middleware/errorHandler.js";

const allowedOrigins = getAllowedOrigins();
const corsOptions: cors.CorsOptions = {
  origin: (origin, callback) => {
    if (!origin || allowedOrigins.includes(origin)) {
      return callback(null, true);
    }
    return callback(new Error("Origin not allowed by CORS"));
  },
  credentials: true
};

const app = express();
const httpServer = createServer(app);
const io = new Server(httpServer, {
  cors: corsOptions,
  transports: ['websocket', 'polling']
});

// Make io accessible to REST controllers so they can trigger the same AI pipeline
app.set('io', io);

app.use(cors(corsOptions));
app.use(securityMiddleware);
app.use(httpLogger);
app.use(express.json());

app.get("/api/ping", (req, res) => {
  res.json({ status: "ok", timestamp: Date.now() });
});

app.get("/", (req, res) => {
  res.status(200).json({
    success: true,
    message: "ThinkRoom AI backend is running",
  });
});

app.use("/api/messages", messageRoutes);
app.use("/api/resources", resourceRoutes);
app.post("/api/users/sync", AuthService.requireAuth as any, syncUser);

app.post("/api/rooms/join", AuthService.requireAuth as any, async (req: any, res: any) => {
  try {
    const normalizedRoomId = RoomAuthorizationService.normalizeRoomId(req.body?.roomId);
    if (!normalizedRoomId) {
      return res.status(400).json({ success: false, message: "Valid roomId is required" });
    }
    const result = await RoomAuthorizationService.joinRoom(req.user?.id, normalizedRoomId, getDB());
    return res.status(200).json({ success: true, ...result });
  } catch (err: any) {
    if (err?.message === "Unauthorized room access") {
      return res.status(403).json({ success: false, message: "Forbidden: Unauthorized room access" });
    }
    return res.status(500).json({ success: false, message: "Failed to join room" });
  }
});

app.get("/api/rooms/:roomId/members", AuthService.requireAuth as any, async (req: any, res: any) => {
  try {
    const members = await RoomAuthorizationService.getRoomMembers(req.user?.id, req.params.roomId, getDB());
    return res.status(200).json({ success: true, data: members });
  } catch (err: any) {
    if (err?.message === "Unauthorized room access") {
      return res.status(403).json({ success: false, message: "Forbidden: Unauthorized room access" });
    }
    return res.status(500).json({ success: false, message: "Failed to fetch room members" });
  }
});

app.post("/api/rooms/:roomId/members", AuthService.requireAuth as any, async (req: any, res: any) => {
  try {
    const identifier = req.body?.email ?? req.body?.userId;
    const invited = await RoomAuthorizationService.inviteMember(req.user?.id, req.params.roomId, identifier, getDB());
    return res.status(200).json({ success: true, data: invited });
  } catch (err: any) {
    if (err?.message === "Unauthorized room access" || err?.message === "Only the room owner can invite teammates") {
      return res.status(403).json({ success: false, message: err.message });
    }
    if (err?.message === "Target user not found") {
      return res.status(404).json({ success: false, message: "Teammate not found. Ask them to sign in first." });
    }
    if (err?.message === "Valid teammate email or user ID is required") {
      return res.status(400).json({ success: false, message: err.message });
    }
    return res.status(500).json({ success: false, message: "Failed to invite teammate" });
  }
});

app.get("/api/memory/:roomId", AuthService.requireAuth as any, async (req: any, res: any) => {
  try {
    const normalizedRoomId = RoomAuthorizationService.normalizeRoomId(req.params.roomId);
    if (!normalizedRoomId) {
      return res.status(400).json({ success: false, message: "Valid roomId is required" });
    }
    await RoomAuthorizationService.requireRoomMember(req.user?.id, normalizedRoomId, getDB());
    const info = await MemoryService.getDebugInfo(normalizedRoomId);
    return res.json({ success: true, ...info });
  } catch (err: any) {
    if (err?.message === "Unauthorized room access") {
      return res.status(403).json({ success: false, message: "Forbidden: Unauthorized room access" });
    }
    return res.status(500).json({ success: false, message: "Failed to fetch room memory" });
  }
});

const startServer = async () => {
  await connectDB();

  setupSocket(io);
  await AIWorker.recoverPendingRooms(io);

  httpServer.on('error', (err) => {
    if ((err as any).code === 'EADDRINUSE') {
      console.error(`\n❌ Port ${PORT} is already in use.`);
      console.error(`   Run this to fix it: Get-Process -Name node | Stop-Process -Force`);
      console.error(`   Or close the other terminal running npm run dev\n`);
      process.exit(1);
    }
    throw err;
  });

  httpServer.listen(PORT, () => {
    console.log(`\n🚀 ThinkRoom AI Server running on port ${PORT}`);
    console.log(`📡 Socket.IO ready`);
    console.log(`🧠 Task extraction pipeline active`);
    console.log(`👻 Shadow AI decision pipeline active`);
    console.log(`─────────────────────────────────────\n`);
  });

  app.use(errorHandler);
};

startServer();

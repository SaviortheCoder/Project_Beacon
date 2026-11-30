// Demo reset: clears every incident so the next run starts clean.
//   npm run reset
// If the server is running, it asks the server (so open consoles and stations update at once).
// If not, it deletes the saved incidents file.
const fs = require("fs");
const path = require("path");
const PORT = Number(process.env.PORT) || 3000;
const FILE = path.join(__dirname, "data", "incidents.json");

fetch(`http://localhost:${PORT}/api/demo/reset`, { method: "POST" })
  .then((r) => r.json())
  .then((r) => console.log(r.ok ? "Reset: the running server cleared all incidents." : `Reset refused: ${r.error}`))
  .catch(() => {
    fs.rmSync(FILE, { force: true });
    console.log("Server not running: deleted backend/data/incidents.json. The next npm start begins clean.");
  });

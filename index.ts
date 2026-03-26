import { mkdir, rename } from "node:fs/promises";
import readline from "node:readline";

// Helper to ask interactive questions
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const ask = (query: string): Promise<string> => new Promise((resolve) => rl.question(query, resolve));

// Helper to check if a command is available
const checkCommandExists = async (command: string): Promise<boolean> => {
	try {
		const checkCmd = process.platform === "win32" ? `where ${command}` : `which ${command}`;
		const proc = Bun.spawn({
			cmd: process.platform === "win32" ? ["cmd", "/c", `where ${command}`] : ["sh", "-c", `which ${command}`],
			stdio: ["ignore", "ignore", "ignore"],
		});
		const exitCode = await proc.exited;
		return exitCode === 0;
	} catch {
		return false;
	}
};

// 1. Parse Arguments
const envFile = process.argv[2] || ".env";
const envPath = `${process.cwd()}/${envFile}`;

console.log(`\n📄 Reading environment from: ${envPath}`);

// 2. Parse the .env file safely
const envFileExists = await Bun.file(envPath).exists();
let parsedEnv: Record<string, string> = {};

if (envFileExists) {
	const text = await Bun.file(envPath).text();
	text.split("\n").forEach((line) => {
		const match = line.match(/^([^#=]+)=(.*)$/);
		if (match && match[1] && match[2] !== undefined) {
			const key = match[1].trim();
			// Remove surrounding quotes if they exist
			const value = match[2].trim().replace(/^['"]|['"]$/g, "");
			parsedEnv[key] = value;
		}
	});
} else {
	console.log(`⚠️  Could not find ${envFile}. Proceeding with manual input.`);
}

// 2.5 Check if pg_dump is available
console.log("\n🔍 Checking if pg_dump is available...");
const pgDumpAvailable = await checkCommandExists("pg_dump");

if (!pgDumpAvailable) {
	console.error("❌ pg_dump is not available on this system.");
	console.error("   Please install PostgreSQL tools:");
	console.error("   - macOS: brew install postgresql");
	console.error("   - Windows: Download from https://www.postgresql.org/download/windows/");
	console.error("   - Linux: apt-get install postgresql-client (Debian/Ubuntu)");
	process.exit(1);
}

console.log("✅ pg_dump found!");

// 3. Extract/Prompt for DB Credentials
console.log("\n🔍 Checking Database Credentials...");
const dbHost = parsedEnv.DB_HOST || parsedEnv.POSTGRES_HOST || await ask("Enter DB Host (e.g., localhost): ");
const dbPort = parsedEnv.DB_PORT || parsedEnv.POSTGRES_PORT || await ask("Enter DB Port (e.g., 5432): ");
const dbUser = parsedEnv.DB_USER || parsedEnv.POSTGRES_USER || await ask("Enter DB User: ");
const dbName = parsedEnv.DB_NAME || parsedEnv.POSTGRES_DB || await ask("Enter DB Name: ");

// 4. Run pg_dump
console.log(`\n💾 Starting pg_dump for database '${dbName}' at ${dbHost}:${dbPort}...`);
console.log(`(You may be prompted for the database password for user '${dbUser}')`);

const dumpFileName = "init.sql";

// Use inherit so the interactive password prompt passes through
const dumpProc = Bun.spawn({
	cmd: ["pg_dump", "-h", dbHost, "-p", dbPort, "-U", dbUser, "-d", dbName, "-f", dumpFileName],
	stdio: ["inherit", "inherit", "inherit"],
	env: {
		...process.env,
		PGPASSWORD: await ask("Enter DB password: "),
	},
});

const exitCode = await dumpProc.exited;

if (exitCode !== 0) {
	console.error(`\n❌ pg_dump failed with exit code ${exitCode}. Aborting.`);
	process.exit(1);
}

console.log(`\n✅ Database dumped successfully to ${dumpFileName}`);

// 5. Parse PostgreSQL version from dump
console.log("\n🐘 Detecting PostgreSQL version from dump file...");
let pgMajorVersion: string = "latest";

try {
	const dumpText = await Bun.file(`${process.cwd()}/${dumpFileName}`).text();
	const firstLines = dumpText.split("\n").slice(0, 20); // only first 20 lines

	for (const line of firstLines) {
		const match = line.match(/database version (\d+)\.(\d+)/i) || line.match(/pg_dump version (\d+)\.(\d+)/i);
		if (match && match[1]) {
			pgMajorVersion = match[1]; // major version is safe now
			console.log(`✅ Detected PostgreSQL major version from dump: ${pgMajorVersion}`);
			break;
		}
	}

	if (pgMajorVersion === "latest") {
		console.log("⚠️ Could not detect version from dump, defaulting to 'latest'.");
	}
} catch (err) {
	console.log("⚠️ Error reading dump file for version detection, defaulting to 'latest'.");
}

// 6. Ask for local Docker mapped port
const dockerPort = await ask(`\n🐳 Which local port should the new Docker DB use? (default: 5432): `);
const finalDockerPort = dockerPort.trim() || "5432";

// 7. File System Maneuvers (Create folder, move file)
const outputDir = `${process.cwd()}/db_dump_init`;
const dbInitDir = `${outputDir}/db_init`;

console.log(`\n📁 Creating directories: ${outputDir} and ${dbInitDir}`);
await mkdir(dbInitDir, { recursive: true });

console.log(`🚚 Moving ${dumpFileName} to ${dbInitDir}/${dumpFileName}`);
await rename(`${process.cwd()}/${dumpFileName}`, `${dbInitDir}/${dumpFileName}`);

const dbPassword = "local_dev_password"

// 8. Generate docker-compose-{db_name}-dump.yml with persistent data + init scripts
const dockerComposeContent = `
services:
  local_db:
    image: postgres:${pgMajorVersion}-alpine
    restart: always
    environment:
      POSTGRES_USER: ${dbUser}
      POSTGRES_PASSWORD: ${dbPassword}
      POSTGRES_DB: ${dbName}
    ports:
      - "${finalDockerPort}:5432"
    volumes:
      - postgres_data:/var/lib/postgresql/data   # persistent DB data
      - ./db_init:/docker-entrypoint-initdb.d   # init scripts

volumes:
  postgres_data:
`;

const composeFileName = `docker-compose-${dbName}-dump.yml`;
const composePath = `${outputDir}/${composeFileName}`;

console.log(`📝 Generating ${composePath}`);
await Bun.write(composePath, dockerComposeContent);

console.log(`\n🎉 All done! To start your local database, run:`);
console.log(`   cd db_dump_init && docker-compose -f ${composeFileName} up -d`);
console.log(`\n📶 To connect to your local database usin psql, run:`);
console.log(`   psql postgres://${dbUser}:${dbPassword}@localhost:${dbPort}/${dbName}`);

rl.close();

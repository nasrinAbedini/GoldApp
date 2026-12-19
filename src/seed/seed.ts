import "reflect-metadata";
import { ConfigService } from "@nestjs/config";
import { NestFactory } from "@nestjs/core";
import { AppModule } from "../app.module";
import { parseInitialUsers } from "../config/initial-users";
import { UserProvisioningService } from "../users/user-provisioning.service";

async function seed() {
  const app = await NestFactory.createApplicationContext(AppModule);
  try {
    const config = app.get(ConfigService);
    const users = parseInitialUsers(config.get<string>("INITIAL_USERS"));
    const provisioning = app.get(UserProvisioningService);
    for (const user of users) {
      await provisioning.provision(
        { userId: user.userId, name: user.name },
        { IRR: user.irrBalance, GOLD: user.goldBalance },
      );
    }
    console.log(`Seeded ${users.length} user(s).`);
  } finally {
    await app.close();
  }
}

void seed().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Seed failed");
  process.exitCode = 1;
});

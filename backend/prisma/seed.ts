import { PrismaClient, Role } from '@prisma/client';
import * as bcrypt from 'bcryptjs';

const SALT_ROUNDS = 12;

async function upsertStaffUser(
  prisma: PrismaClient,
  email: string,
  name: string,
  password: string,
  role: Role,
) {
  const passwordHash = await bcrypt.hash(password, SALT_ROUNDS);
  return prisma.user.upsert({
    where: { email: email.toLowerCase() },
    update: {
      name,
      role,
    },
    create: {
      email: email.toLowerCase(),
      name,
      passwordHash,
      role,
    },
    select: { id: true, email: true, role: true },
  });
}

async function main() {
  const isProd = process.env.NODE_ENV === 'production';

  const adminEmail =
    process.env.SEED_ADMIN_EMAIL || (isProd ? '' : 'admin@example.com');
  const adminPassword =
    process.env.SEED_ADMIN_PASSWORD || (isProd ? '' : 'password123');
  const agentEmail =
    process.env.SEED_AGENT_EMAIL || (isProd ? '' : 'agent@example.com');
  const agentPassword =
    process.env.SEED_AGENT_PASSWORD || (isProd ? '' : 'password123');

  if (isProd && (!adminEmail || !adminPassword)) {
    throw new Error(
      'In production, SEED_ADMIN_EMAIL and SEED_ADMIN_PASSWORD must be explicitly configured.',
    );
  }

  const prisma = new PrismaClient();
  try {
    if (adminEmail && adminPassword) {
      const admin = await upsertStaffUser(
        prisma,
        adminEmail,
        process.env.SEED_ADMIN_NAME || 'System Administrator',
        adminPassword,
        Role.ADMIN,
      );
      console.log(`Seeded ADMIN account: ${admin.email} (${admin.id})`);
    }

    if (agentEmail && agentPassword) {
      const agent = await upsertStaffUser(
        prisma,
        agentEmail,
        process.env.SEED_AGENT_NAME || 'Support Specialist',
        agentPassword,
        Role.AGENT,
      );
      console.log(`Seeded AGENT account: ${agent.email} (${agent.id})`);
    }
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error('Database seed failed:', err);
  process.exit(1);
});

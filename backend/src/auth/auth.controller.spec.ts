import { NotFoundException, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { Role } from '@prisma/client';
import { Request, Response } from 'express';
import { ACCESS_COOKIE_NAME, AuthController, CSRF_COOKIE_NAME, REFRESH_COOKIE_NAME } from './auth.controller';
import { AuthService } from './auth.service';

describe('AuthController', () => {
  let controller: AuthController;
  let authService: Record<string, jest.Mock>;

  const mockUser = {
    id: 'user-1',
    name: 'Jane Doe',
    email: 'jane@example.com',
    role: Role.CUSTOMER,
    createdAt: new Date(),
  };

  const makeResponse = () =>
    ({
      cookie: jest.fn(),
      clearCookie: jest.fn(),
    }) as unknown as Response;

  beforeEach(async () => {
    authService = {
      register: jest.fn().mockResolvedValue({
        message: 'Registration successful',
        user: mockUser,
        accessToken: 'acc-jwt',
        refreshToken: 'ref-jwt',
      }),
      login: jest.fn().mockResolvedValue({
        message: 'Login successful',
        user: mockUser,
        accessToken: 'acc-jwt',
        refreshToken: 'ref-jwt',
      }),
      refreshSession: jest.fn().mockResolvedValue({
        message: 'Session refreshed',
        user: mockUser,
        accessToken: 'acc-jwt-2',
        refreshToken: 'ref-jwt-2',
      }),
      revokeToken: jest.fn().mockResolvedValue(undefined),
      getAccessMaxAgeMs: jest.fn().mockReturnValue(900_000),
      getRefreshMaxAgeMs: jest.fn().mockReturnValue(604_800_000),
      getProfile: jest.fn().mockResolvedValue(mockUser),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [AuthController],
      providers: [
        { provide: AuthService, useValue: authService },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((key: string) => (key === 'NODE_ENV' ? 'production' : undefined)),
          },
        },
      ],
    }).compile();

    controller = module.get<AuthController>(AuthController);
  });

  it('sets HttpOnly access/refresh cookies on login without exposing JWTs in JSON', async () => {
    const res = makeResponse();
    const body = await controller.login({ email: 'jane@example.com', password: 'password123' }, res);

    expect(body).toEqual({ message: 'Login successful', user: mockUser });
    expect((body as unknown as Record<string, unknown>).accessToken).toBeUndefined();
    expect((body as unknown as Record<string, unknown>).refreshToken).toBeUndefined();

    expect(res.cookie).toHaveBeenCalledWith(
      ACCESS_COOKIE_NAME,
      'acc-jwt',
      expect.objectContaining({ httpOnly: true, secure: true, sameSite: 'strict', path: '/' }),
    );
    expect(res.cookie).toHaveBeenCalledWith(
      REFRESH_COOKIE_NAME,
      'ref-jwt',
      expect.objectContaining({ httpOnly: true, secure: true, sameSite: 'strict', path: '/api/auth' }),
    );
  });

  it('rotates both cookies on /api/auth/refresh and rejects missing refresh cookie', async () => {
    const res = makeResponse();
    await expect(
      controller.refresh({ cookies: {} } as unknown as Request, res),
    ).rejects.toThrow(UnauthorizedException);

    const refreshed = await controller.refresh(
      { cookies: { [REFRESH_COOKIE_NAME]: 'ref-jwt' } } as unknown as Request,
      res,
    );

    expect(authService.refreshSession).toHaveBeenCalledWith('ref-jwt');
    expect(refreshed).toEqual({ message: 'Session refreshed', user: mockUser });
    expect(res.cookie).toHaveBeenCalledWith(ACCESS_COOKIE_NAME, 'acc-jwt-2', expect.any(Object));
    expect(res.cookie).toHaveBeenCalledWith(REFRESH_COOKIE_NAME, 'ref-jwt-2', expect.any(Object));
  });

  it('revokes tokens (cookie or Bearer fallback) and clears cookies on logout', async () => {
    const res = makeResponse();
    await controller.logout(
      {
        cookies: { [REFRESH_COOKIE_NAME]: 'ref-jwt' },
        headers: { authorization: 'Bearer ext-access-jwt' },
      } as unknown as Request,
      res,
    );

    expect(authService.revokeToken).toHaveBeenCalledWith('ext-access-jwt', 'ref-jwt');
    expect(res.clearCookie).toHaveBeenCalledWith(
      ACCESS_COOKIE_NAME,
      expect.objectContaining({ httpOnly: true, path: '/' }),
    );
    expect(res.clearCookie).toHaveBeenCalledWith(
      REFRESH_COOKIE_NAME,
      expect.objectContaining({ httpOnly: true, path: '/api/auth' }),
    );
    expect(res.clearCookie).toHaveBeenCalledWith(
      CSRF_COOKIE_NAME,
      expect.objectContaining({ path: '/' }),
    );
  });

  it('disables RBAC test endpoints with NotFoundException when NODE_ENV=production', () => {
    expect(() =>
      controller.adminOnlyCheck({
        id: 'admin-1',
        name: 'Admin',
        email: 'admin@example.com',
        role: Role.ADMIN,
        createdAt: new Date(),
      }),
    ).toThrow(NotFoundException);

    expect(() =>
      controller.agentOnlyCheck({
        id: 'agent-1',
        name: 'Agent',
        email: 'agent@example.com',
        role: Role.AGENT,
        createdAt: new Date(),
      }),
    ).toThrow(NotFoundException);
  });
});

import { ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { UserRole } from '../../users/entities/user/user.entity';
import { ROLES_KEY } from '../decorators/roles.decorator';
import { RolesGuard } from './roles.guard';

type MockExecutionContext = {
  getHandler: () => unknown;
  getClass: () => unknown;
  switchToHttp: () => { getRequest: () => { user?: { role: UserRole } } };
};

const createExecutionContext = (user?: {
  role: UserRole;
}): MockExecutionContext => {
  const handler = () => undefined;
  class TestController {}
  return {
    getHandler: () => handler,
    getClass: () => TestController,
    switchToHttp: () => ({
      getRequest: () => ({ user }),
    }),
  };
};

describe('RolesGuard', () => {
  let guard: RolesGuard;
  let reflector: { getAllAndOverride: jest.Mock };

  beforeEach(() => {
    reflector = {
      getAllAndOverride: jest.fn(),
    };
    guard = new RolesGuard(reflector as unknown as Reflector);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('allows access when no roles are required', () => {
    reflector.getAllAndOverride.mockReturnValue(undefined);

    const context = createExecutionContext();
    const result = guard.canActivate(context as never);

    expect(reflector.getAllAndOverride).toHaveBeenCalledWith(ROLES_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    expect(result).toBe(true);
  });

  it('throws when roles are required but user is missing', () => {
    reflector.getAllAndOverride.mockReturnValue([UserRole.USER]);

    expect(() => guard.canActivate(createExecutionContext() as never)).toThrow(
      new ForbiddenException('User not authenticated'),
    );
  });

  it('allows admin regardless of required role', () => {
    reflector.getAllAndOverride.mockReturnValue([UserRole.USER]);

    const result = guard.canActivate(
      createExecutionContext({ role: UserRole.ADMIN }) as never,
    );

    expect(result).toBe(true);
  });

  it('throws when user role is not permitted', () => {
    reflector.getAllAndOverride.mockReturnValue([UserRole.ADMIN]);

    expect(() =>
      guard.canActivate(
        createExecutionContext({ role: UserRole.USER }) as never,
      ),
    ).toThrow(
      new ForbiddenException(
        'You do not have permission (role) for this resource',
      ),
    );
  });

  it('allows when user role is permitted', () => {
    reflector.getAllAndOverride.mockReturnValue([UserRole.USER]);

    const result = guard.canActivate(
      createExecutionContext({ role: UserRole.USER }) as never,
    );

    expect(result).toBe(true);
  });
});

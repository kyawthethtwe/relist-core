import { Reflector } from '@nestjs/core';
import { ExecutionContext } from '@nestjs/common';

const superCanActivateMock = jest.fn<boolean, [ExecutionContext]>();
const authGuardFactoryMock = jest.fn().mockImplementation(() => {
  return class MockAuthGuard {
    canActivate(context: ExecutionContext) {
      return superCanActivateMock(context);
    }
  };
});

jest.mock('@nestjs/passport', () => ({
  AuthGuard: authGuardFactoryMock,
}));

import { IS_PUBLIC_KEY } from '../decorators/public.decorator';
import { JwtAuthGuard } from './jwt-auth.guard';

describe('JwtAuthGuard', () => {
  let guard: JwtAuthGuard;
  let reflector: { getAllAndOverride: jest.Mock };
  let context: ExecutionContext;

  beforeEach(() => {
    reflector = {
      getAllAndOverride: jest.fn(),
    };
    guard = new JwtAuthGuard(reflector as unknown as Reflector);
    context = {
      getHandler: jest.fn(),
      getClass: jest.fn(),
    } as unknown as ExecutionContext;
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('registers passport jwt strategy guard', () => {
    expect(authGuardFactoryMock).toHaveBeenCalledWith('jwt');
  });

  it('returns true for public routes and does not call super', () => {
    reflector.getAllAndOverride.mockReturnValue(true);

    const result = guard.canActivate(context);

    expect(reflector.getAllAndOverride).toHaveBeenCalledWith(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    expect(superCanActivateMock).not.toHaveBeenCalled();
    expect(result).toBe(true);
  });

  it('delegates to passport guard when route is not public', () => {
    reflector.getAllAndOverride.mockReturnValue(false);
    superCanActivateMock.mockReturnValue(true);

    const result = guard.canActivate(context);

    expect(superCanActivateMock).toHaveBeenCalledWith(context);
    expect(result).toBe(true);
  });
});

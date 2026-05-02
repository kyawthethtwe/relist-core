import { UnauthorizedException } from '@nestjs/common';
import { AuthProvider, UserRole } from '../../users/entities/user/user.entity';
import { AuthService } from '../auth.service';
import { LocalStrategy } from './local.strategy';

describe('LocalStrategy', () => {
  let strategy: LocalStrategy;
  let authService: { validateUser: jest.Mock };

  beforeEach(() => {
    authService = {
      validateUser: jest.fn(),
    };
    strategy = new LocalStrategy(authService as unknown as AuthService);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('uses email as username field', () => {
    expect(
      (strategy as unknown as { _usernameField: string })._usernameField,
    ).toBe('email');
  });

  it('returns user when credentials are valid', async () => {
    const user = {
      id: 'user-1',
      email: 'user@test.com',
      name: 'User',
      role: UserRole.USER,
      provider: AuthProvider.EMAIL,
    };
    authService.validateUser.mockResolvedValue(user);

    const result = await strategy.validate('user@test.com', 'Strong1!');

    expect(authService.validateUser).toHaveBeenCalledWith(
      'user@test.com',
      'Strong1!',
    );
    expect(result).toEqual(user);
  });

  it('throws unauthorized when credentials are invalid', async () => {
    authService.validateUser.mockResolvedValue(null);

    await expect(strategy.validate('user@test.com', 'wrong')).rejects.toThrow(
      new UnauthorizedException('Invalid credentials'),
    );
  });
});

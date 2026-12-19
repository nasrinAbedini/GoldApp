import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from "@nestjs/common";

export function hasManagerCredentials(
  authorization?: string,
  managerId?: string,
) {
  return Boolean(
    process.env.MANAGER_TOKEN &&
    authorization === `Bearer ${process.env.MANAGER_TOKEN}` &&
    managerId &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      managerId,
    ),
  );
}

@Injectable()
export class ManagerAuthGuard implements CanActivate {
  canActivate(context: ExecutionContext) {
    const request = context
      .switchToHttp()
      .getRequest<{ headers: Record<string, string | undefined> }>();
    if (
      hasManagerCredentials(
        request.headers.authorization,
        request.headers["x-manager-id"],
      )
    )
      return true;
    throw new UnauthorizedException({
      code: "MANAGER_AUTH_REQUIRED",
      message: "Manager credentials required",
    });
  }
}

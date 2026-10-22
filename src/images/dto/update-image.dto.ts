import { PartialType, PickType } from '@nestjs/mapped-types';
import { CreateImageDto } from './create-image.dto';

// Only display metadata can change. entityId, entityType and type say which
// listing or profile owns the image; accepting them here would let an owner
// move their image onto someone else's listing, since authorization checks
// the entity the image belongs to before the update.
export class UpdateImageDto extends PartialType(
  PickType(CreateImageDto, ['alt', 'isMain', 'order'] as const),
) {}

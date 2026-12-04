import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

export class ReplyTicketDto {
  @ApiProperty({
    example: 'Hello, I have issued your replacement shipment.',
    description: 'Reply content sent by the support agent into the customer thread',
  })
  @IsString()
  @IsNotEmpty({ message: 'Reply content cannot be empty' })
  @MaxLength(4000, { message: 'Reply content cannot exceed 4000 characters' })
  content: string;
}

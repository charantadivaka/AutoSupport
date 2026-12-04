import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

export class ResolveTicketDto {
  @ApiProperty({
    example: 'Replacement unit dispatched under warranty claim #WR-4021.',
    description: 'Resolution notes explaining how the ticket was resolved',
  })
  @IsString()
  @IsNotEmpty({ message: 'Resolution notes cannot be empty' })
  @MaxLength(4000, { message: 'Resolution notes cannot exceed 4000 characters' })
  resolutionNotes: string;
}
